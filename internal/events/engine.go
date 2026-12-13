// Package events evaluates local reminders. Its only durable dependency is the
// workspace writer. Neither the model host nor a webview is needed to scan.
package events

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

var (
	invalid     = errors.New("invalid_event_input")
	missing     = errors.New("event_not_found")
	conflict    = errors.New("revision_conflict")
	unavailable = errors.New("storage_unavailable")
)

type Engine struct {
	AuthorizeReminder func(*sql.Tx, string, int64, string, string) (string, error)
	db                *store.DB
	now               func() time.Time
	scan              sync.Mutex
	Wake              chan struct{}
}

func New(db *store.DB) *Engine { return &Engine{db: db, now: wallClock, Wake: make(chan struct{}, 1)} }
func (e *Engine) Signal() {
	select {
	case e.Wake <- struct{}{}:
	default:
	}
}
func (e *Engine) write(fn func(*sql.Tx) error) (err error) {
	if e.db == nil {
		return unavailable
	}
	tx, err := e.db.Begin()
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}
func key(fields ...string) string {
	// An array of strings has no unsupported JSON values or ambiguous separators.
	data, err := json.Marshal(fields)
	if err != nil {
		panic(err)
	}
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

type slot struct {
	ID, Revision, Fire, Lease                                          int64
	Provider, Source, Key, Rule, Type, Subject, Snapshot, Point, Batch string
}

func (e *Engine) claim(now time.Time) (page []slot, err error) {
	err = e.write(func(tx *sql.Tx) (result error) {
		if err := e.enqueue(tx, now); err != nil {
			return err
		}
		day := now.Format(time.DateOnly)
		// The first scan of the local day is the daily slot, even across a missing
		// midnight. A repeated wall-clock hour cannot create a second occurrence.
		if _, err := tx.Exec(`INSERT OR IGNORE INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at)
 SELECT json_array('daily',id,revision,?), 'daily','exchange',id,revision,'pending',?,?
 FROM exchange x WHERE deleted=0 AND pending_revision>organized_revision
 AND NOT EXISTS(SELECT 1 FROM schedule WHERE source_key=json_array('daily',x.id,x.revision,?))`, day, day, now.Unix(), day); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO event_batch(id,cutoff,high_water)
 SELECT ?,?,(SELECT max(id) FROM schedule)
 WHERE NOT EXISTS(SELECT 1 FROM event_batch WHERE closed=0)
 AND EXISTS(SELECT 1 FROM schedule WHERE state='pending' AND next_fire_at<=?)`, rand.Text(), now.Unix(), now.Unix()); err != nil {
			return err
		}
		rows, err := tx.Query(`UPDATE schedule SET batch_id=(SELECT id FROM event_batch WHERE closed=0),lease_until=?
 WHERE id IN (SELECT s.id FROM schedule s JOIN event_batch b ON b.closed=0
 WHERE s.state='pending' AND s.next_fire_at<=b.cutoff AND s.id<=b.high_water AND s.lease_until<=?
 ORDER BY s.next_fire_at,s.id LIMIT 100)
 RETURNING id,provider_id,source_type,source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at,batch_id,lease_until`, now.Unix()+120, now.Unix())
		if err != nil {
			return err
		}
		defer func() { result = errors.Join(result, rows.Close()) }()
		for rows.Next() {
			var s slot
			if err = rows.Scan(&s.ID, &s.Provider, &s.Source, &s.Key, &s.Rule, &s.Type, &s.Subject, &s.Revision, &s.Snapshot, &s.Point, &s.Fire, &s.Batch, &s.Lease); err != nil {
				return err
			}
			page = append(page, s)
		}
		return rows.Err()
	})
	return
}

// validSQL is shared by evaluation, pre-submission and activation. Snapshot
// versions remain immutable even if the live record has since changed.
const validSQL = `CASE
 WHEN r.enabled=0 THEN 'disabled'
 WHEN s.subject_type='work_item' AND (NOT EXISTS(SELECT 1 FROM work_item w WHERE w.id=s.subject_id AND w.deleted=0) OR EXISTS(SELECT 1 FROM schedule n WHERE n.subject_type='work_item' AND n.subject_id=s.subject_id AND n.revision>s.revision)) THEN 'stale'
 WHEN s.subject_type='commitment' AND NOT EXISTS(
 SELECT 1 FROM commitment c WHERE c.id=s.subject_id AND c.revision=s.revision AND c.deleted=0 AND c.status='agreed' AND c.due_at=s.slot AND c.due_at<>'') THEN 'stale'
 WHEN s.rule_id='due' AND unixepoch(substr(s.slot,1,19)||'Z')<=?1 THEN 'expired'
 WHEN s.rule_id='daily' AND NOT EXISTS(SELECT 1 FROM exchange x WHERE x.id=s.subject_id AND x.deleted=0 AND x.revision=s.revision AND x.pending_revision>x.organized_revision) THEN 'stale'
 WHEN s.subject_type='external' AND NOT EXISTS(SELECT 1 FROM event_cursor c WHERE c.subject_id=s.subject_id AND c.authorized=1) THEN 'revoked'
 WHEN s.subject_type='external' AND NOT EXISTS(SELECT 1 FROM event_cursor c WHERE c.subject_id=s.subject_id AND c.seq=s.revision) THEN 'stale'
 WHEN s.rule_id='change' AND s.next_fire_at<?1-86400 THEN 'expired'
 ELSE '' END`

func (e *Engine) evaluatePage(tx *sql.Tx, page []slot, now time.Time) error {
	var current map[string]plan
	for _, s := range page {
		if s.Type == "assignment" && current == nil {
			var err error
			current, err = e.plans(tx, now)
			if err != nil {
				return err
			}
		}
		if err := evaluate(tx, s, now, current[s.Key]); err != nil {
			return err
		}
	}
	return nil
}

func evaluate(tx *sql.Tx, s slot, now time.Time, p plan) error {
	result, err := tx.Exec("UPDATE schedule SET state='done' WHERE id=? AND lease_until=? AND batch_id=? AND state='pending'", s.ID, s.Lease, s.Batch)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil || n == 0 {
		return err
	}
	var reason string
	var version int64
	var enabled bool
	if err = tx.QueryRow("SELECT "+validSQL+",r.version,r.enabled FROM schedule s JOIN trigger_rule r ON r.id=s.rule_id WHERE s.id=?2", now.Unix(), s.ID).Scan(&reason, &version, &enabled); err != nil {
		return err
	}
	if s.Source == "" {
		s.Source = s.Type
	}
	effect := key("local", s.Rule, s.Type, s.Subject, s.Point, "inbox")
	snapshot := s.Snapshot
	if s.Type == "assignment" {
		effect = key("local", s.Key, "inbox")
		snapshot = s.Point
		if reason == "" {
			if p.Key == "" {
				reason = "stale"
			} else if p.Snapshot != s.Snapshot {
				reason = "revoked"
			}
		}
		if s.Rule == "brief" {
			effect = key("brief", s.Point)
		}
	}
	outcome := "triggered"
	if reason == "" {
		var duplicate, cooling bool
		if err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM inbox WHERE effect_key=?),
 EXISTS(SELECT 1 FROM local_event e JOIN inbox i ON i.event_id=e.id WHERE e.subject_type=? AND e.subject_id=? AND e.kind=? AND i.created_at>?)`, effect, s.Type, s.Subject, s.Rule, now.Unix()-21600).Scan(&duplicate, &cooling); err != nil {
			return err
		}
		if duplicate {
			reason = "duplicate"
		} else if cooling && s.Type != "assignment" {
			reason = "cooldown"
		}
	}
	if reason != "" {
		outcome = "skipped"
	}
	id := rand.Text()
	if _, err = tx.Exec(`INSERT INTO local_event(id,provider_id,source_type,source_key,kind,subject_type,subject_id,revision,snapshot,occurred_at,received_at,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, s.Provider, s.Source, s.Key, s.Rule, s.Type, s.Subject, s.Revision, snapshot, s.Fire, now.Unix(), outcome); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO event_trace VALUES(NULL,?,?,?,?,?,'rule',?,?,?)", id, s.Rule, version, enabled, outcome, s.Rule, reason, now.Unix()); err != nil {
		return err
	}
	if reason != "" {
		return nil
	}
	if s.Rule == "brief" {
		raw, err := json.Marshal(p.refs)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO personal_brief VALUES(?,?,?)", s.Point, id, string(raw)); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("INSERT INTO inbox(effect_key,event_id,batch_id,created_at) VALUES(?,?,?,?)", effect, id, s.Batch, now.Unix()); err != nil {
		return err
	}
	_, err = tx.Exec("INSERT INTO event_trace VALUES(NULL,?,?,?,?,?,'inbox',?,'',?)", id, s.Rule, version, enabled, outcome, effect, now.Unix())
	return err
}

func (e *Engine) Scan() error {
	e.scan.Lock()
	defer e.scan.Unlock()
	var resumed bool
	for {
		now := e.now()
		page, err := e.claim(now)
		if err != nil {
			return err
		}
		if len(page) == 0 {
			if err := e.finish(now); err != nil {
				return err
			}
			// A replacement may be beyond the old batch high-water mark.
			// Drain it once after closing that batch, including after restart.
			// Don't spin on outstanding leases or continuously changing inputs.
			if resumed {
				return nil
			}
			var pending bool
			if err := e.db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM event_batch WHERE closed=0)
 AND EXISTS(SELECT 1 FROM schedule WHERE state='pending' AND rule_id='brief' AND next_fire_at<=? AND lease_until<=?)`, now.Unix(), now.Unix()).Scan(&pending); err != nil {
				return err
			}
			if !pending {
				return nil
			}
			resumed = true
			continue
		}
		if err = e.write(func(tx *sql.Tx) error {
			return e.evaluatePage(tx, page, e.now())
		}); err != nil {
			return err
		}
	}
}
