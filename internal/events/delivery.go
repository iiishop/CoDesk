package events

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"time"
)

func quiet(now time.Time, start, end string) bool {
	v := now.Format("15:04")
	if start > end {
		return v >= start || v < end
	}
	return v >= start && v < end
}

// Publish only when all pages (including any unexpired leases) are complete.
func (e *Engine) finish(now time.Time) error {
	return e.write(func(tx *sql.Tx) error {
		var batch string
		err := tx.QueryRow(`UPDATE event_batch SET closed=1 WHERE closed=0 AND NOT EXISTS(
 SELECT 1 FROM schedule WHERE state='pending' AND id<=high_water AND next_fire_at<=cutoff) RETURNING id`).Scan(&batch)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var count int
		var effect string
		if err = tx.QueryRow("SELECT count(*),coalesce(min(effect_key),'') FROM inbox WHERE batch_id=?", batch).Scan(&count, &effect); err != nil || count == 0 {
			return err
		}
		at := now.Unix()
		var day string
		if err = tx.QueryRow(`SELECT CASE WHEN min(s.rule_id='daily')=1 THEN min(s.slot) ELSE '' END
 FROM inbox i JOIN local_event e ON e.id=i.event_id JOIN schedule s ON s.source_key=e.source_key WHERE i.batch_id=?`, batch).Scan(&day); err != nil {
			return err
		}
		if count > 1 || day != "" {
			effect = key("summary", batch)
			if day != "" {
				effect = key("daily", day)
			}
			if _, err = tx.Exec("UPDATE inbox SET summary_id=? WHERE batch_id=?", effect, batch); err != nil {
				return err
			}
			if _, err = tx.Exec("INSERT INTO inbox(effect_key,batch_id,created_at,count) VALUES(?,?,?,?) ON CONFLICT(effect_key) DO UPDATE SET count=count+excluded.count,read_at=0", effect, batch, at, count); err != nil {
				return err
			}
			if _, err = tx.Exec(`UPDATE local_event SET outcome='merged' WHERE id IN (SELECT event_id FROM inbox WHERE batch_id=?)`, batch); err != nil {
				return err
			}
			if _, err = tx.Exec(`INSERT INTO event_trace SELECT NULL,t.event_id,t.rule_id,t.rule_version,t.enabled,'merged','summary',?,'',?
 FROM event_trace t JOIN inbox i ON i.event_id=t.event_id WHERE i.batch_id=? AND t.target_type='rule'`, effect, at, batch); err != nil {
				return err
			}
		}
		if day != "" {
			var existing string
			err = tx.QueryRow("SELECT id FROM delivery WHERE effect_key=?", effect).Scan(&existing)
			if err == nil {
				// Additional entries extend the same local-day card, never resubmit.
				_, err = tx.Exec(`INSERT INTO event_trace SELECT NULL,t.event_id,t.rule_id,t.rule_version,t.enabled,'merged','delivery',?,'daily_group',?
 FROM inbox i JOIN event_trace t ON t.event_id=i.event_id WHERE i.batch_id=? AND t.target_type='rule'`, existing, at, batch)
				return err
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		id := rand.Text()
		if _, err = tx.Exec("INSERT INTO delivery(id,effect_key,channel,state) VALUES(?,?,'native','pending')", id, effect); err != nil {
			return err
		}
		return record(tx, id, "pending", "", at)
	})
}
func record(tx *sql.Tx, id, state, reason string, at int64) error {
	if _, err := tx.Exec("UPDATE delivery SET state=?,error_code=?,attempt_at=CASE WHEN ?='attempted' THEN ? ELSE attempt_at END WHERE id=?", state, reason, state, at, id); err != nil {
		return err
	}
	outcome := state
	if state == "quiet" {
		outcome = "skipped"
	}
	if state == "failed" || state == "unknown" {
		if _, err := tx.Exec("UPDATE local_event SET outcome='failed' WHERE id IN (SELECT event_id FROM event_trace WHERE target_type='delivery' AND target_id=?)", id); err != nil {
			return err
		}
	}
	_, err := tx.Exec(`INSERT INTO event_trace SELECT NULL,t.event_id,t.rule_id,t.rule_version,t.enabled,?,'delivery',?,?,?
 FROM delivery d JOIN inbox i ON i.effect_key=d.effect_key OR i.summary_id=d.effect_key
 JOIN event_trace t ON t.event_id=i.event_id AND t.target_type='rule' WHERE d.id=? OR d.digest_id=?`, outcome, id, reason, at, id, id)
	return err
}

// Recover is run once before starting the worker. There is no automatic
// transition from attempted back to pending.
func (e *Engine) Recover() error {
	return e.write(func(tx *sql.Tx) error {
		rows, err := tx.Query("SELECT id FROM delivery WHERE state='attempted'")
		if err != nil {
			return err
		}
		ids, err := collect(rows, func(r *sql.Rows, id *string) error { return r.Scan(id) })
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err = record(tx, id, "unknown", "interrupted", e.now().Unix()); err != nil {
				return err
			}
		}
		return nil
	})
}

const eligible = `SELECT s.subject_type,s.source_key,s.snapshot FROM delivery d JOIN delivery part ON part.id=d.id OR part.digest_id=d.id
 JOIN inbox i ON i.effect_key=part.effect_key OR i.summary_id=part.effect_key
 JOIN local_event ev ON ev.id=i.event_id JOIN schedule s ON s.source_key=ev.source_key
 JOIN trigger_rule r ON r.id=s.rule_id JOIN event_trace t ON t.event_id=ev.id AND t.target_type='rule'
 WHERE d.id=?2 AND r.version=t.rule_version AND (` + validSQL + `)=''`

// All members of a digest are checked in one snapshot, including independent
// deadlines on the same assignment. A changed fact cannot validate its sibling.
func (e *Engine) eligibleCount(tx *sql.Tx, id, filter string, now time.Time) (int, error) {
	rows, err := tx.Query(eligible+filter, now.Unix(), id)
	if err != nil {
		return 0, err
	}
	members, err := collect(rows, func(row *sql.Rows, s *slot) error { return row.Scan(&s.Type, &s.Key, &s.Snapshot) })
	if err != nil {
		return 0, err
	}
	n := 0
	var current map[string]plan
	for _, s := range members {
		if s.Type == "assignment" {
			if current == nil {
				current, err = e.plans(tx, now)
				if err != nil {
					return 0, err
				}
			}
			if p, ok := current[s.Key]; !ok || p.Snapshot != s.Snapshot {
				continue
			}
		}
		n++
	}
	return n, nil
}

// Recheck follows the OS permission call, which may have taken seconds.
func (e *Engine) Recheck(id string) (n int, err error) {
	err = e.write(func(tx *sql.Tx) error {
		var x error
		n, x = e.eligibleCount(tx, id, " AND d.state='attempted' AND i.read_at=0 AND (SELECT native FROM event_settings)=1", e.now())
		return x
	})
	return
}
func (e *Engine) CanOpen(id string) bool {
	var n int
	err := e.write(func(tx *sql.Tx) error {
		var x error
		n, x = e.eligibleCount(tx, id, " AND d.state IN ('submitted','attempted') AND (SELECT native FROM event_settings)=1", e.now())
		return x
	})
	return err == nil && n > 0
}

// Dispatch is owned by a single worker. The callback sees only an opaque
// delivery handle and a count, and runs outside all SQLite transactions.
func (e *Engine) Dispatch(visible func() bool, send func(string, int) string) error {
	for {
		var id string
		var count int
		var attempt bool
		foreground := visible()
		now := e.now()
		err := e.write(func(tx *sql.Tx) error {
			var start, end string
			var native bool
			if err := tx.QueryRow("SELECT quiet_start,quiet_end,native FROM event_settings").Scan(&start, &end, &native); err != nil {
				return err
			}
			silent := quiet(now, start, end)
			err := tx.QueryRow(`SELECT id FROM delivery WHERE state='pending' OR (state='quiet' AND NOT ?) ORDER BY rowid DESC LIMIT 1`, silent && native).Scan(&id)
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			if !silent && native {
				// Preserve each original delivery and link all deferred details to the
				// single post-quiet submission. Revalidate every member before counting.
				if _, err = tx.Exec(`UPDATE delivery SET state='merged',digest_id=? WHERE state='quiet' AND id<>?`, id, id); err != nil {
					return err
				}
				if _, err = tx.Exec(`INSERT INTO event_trace SELECT NULL,t.event_id,t.rule_id,t.rule_version,t.enabled,'merged','delivery',t.target_id,'digest',?
 FROM event_trace t JOIN delivery d ON d.id=t.target_id WHERE t.target_type='delivery' AND t.outcome='pending' AND d.digest_id=?`, now.Unix(), id); err != nil {
					return err
				}
			}
			if count, err = e.eligibleCount(tx, id, " AND i.read_at=0", now); err != nil {
				return err
			}
			var limited bool
			if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM delivery WHERE attempt_at>0 AND attempt_at>?)", now.Unix()-900).Scan(&limited); err != nil {
				return err
			}
			switch {
			case !native:
				return record(tx, id, "skipped", "native_off", now.Unix())
			case count == 0:
				return record(tx, id, "skipped", "invalidated", now.Unix())
			case silent:
				return record(tx, id, "quiet", "quiet", now.Unix())
			case foreground:
				return record(tx, id, "skipped", "foreground", now.Unix())
			case limited:
				return record(tx, id, "skipped", "rate_limit", now.Unix())
			}
			attempt = true
			return record(tx, id, "attempted", "", now.Unix())
		})
		if err != nil || id == "" {
			return err
		}
		if !attempt {
			continue
		}
		code := send(id, count)
		state := "submitted"
		switch code {
		case "":
		case "invalidated", "foreground":
			state = "skipped"
		case "unconfirmed":
			state = "unknown"
		default:
			state = "failed"
		}
		if err = e.write(func(tx *sql.Tx) error {
			if state == "failed" || state == "unknown" {
				if _, err := tx.Exec("UPDATE event_settings SET native=0"); err != nil {
					return err
				}
			}
			return record(tx, id, state, code, e.now().Unix())
		}); err != nil {
			return err
		}
	}
}

// Failure records initialization failures even when no reminder exists.
// No artificial inbox item or unread count is created for a settings change.
func (e *Engine) Failure(code string) error {
	return e.write(func(tx *sql.Tx) error {
		id, d, at := rand.Text(), rand.Text(), e.now().Unix()
		if _, err := tx.Exec("UPDATE event_settings SET native=0"); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO local_event(id,provider_id,source_type,source_key,kind,subject_type,subject_id,revision,snapshot,occurred_at,received_at,outcome)
 VALUES(?,'local','settings',?,'notification','channel','native',1,'off',?,?,'failed')`, id, id, at, at); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO delivery(id,channel,state,error_code) VALUES(?,'native','failed',?)", d, code); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT INTO event_trace VALUES(NULL,?,'notification',1,0,'failed','delivery',?,?,?)", id, d, code, at)
		return err
	})
}
