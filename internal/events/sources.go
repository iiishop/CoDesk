package events

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"
)

// Snapshot is a trusted connector observation, never a frontend binding.
// Observed orders authoritative refreshes, not remote edits.
type Snapshot struct {
	WorkItemID                                           string
	ProviderID, Account, SourceType, ID, Upstream, State string
	Observed                                             time.Time
	Authorized                                           bool
}

func (s Snapshot) SubjectID() string { return key(s.ProviderID, s.Account, s.SourceType, s.ID) }

func (e *Engine) Accept(s Snapshot) error {
	err := e.write(func(tx *sql.Tx) error { return AcceptTx(tx, s) })
	if err == nil {
		e.Signal()
	}
	return err
}

// AcceptTx allows a connector to advance its page cursor in the same transaction.
func AcceptTx(tx *sql.Tx, s Snapshot) error {
	if s.Account == "" || s.ID == "" || s.Observed.IsZero() || s.ProviderID == "" || s.ProviderID == "local" || s.SourceType == "" || (s.Authorized && s.State == "") {
		return invalid
	}
	for _, v := range []string{s.WorkItemID, s.ProviderID, s.SourceType, s.Account, s.ID, s.Upstream, s.State} {
		if len(v) > 512 || !utf8.ValidString(v) {
			return invalid
		}
	}
	id := s.SubjectID()
	var prev string
	var seq, at int64
	var allowed bool
	err := tx.QueryRow("SELECT state,seq,authorized,observed FROM event_cursor WHERE subject_id=?", id).Scan(&prev, &seq, &allowed, &at)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// A revoked observation carries no visible state. Validate ordering and
	// authorization before deduplication can bypass a conflict or mutate event_seen.
	if !s.Authorized {
		s.State = ""
	}
	observed := s.Observed.UnixNano()
	if err == nil {
		inconsistent := allowed != s.Authorized || prev != s.State
		if observed < at || (observed == at && inconsistent) {
			return conflict
		}
	}
	if s.Authorized && s.Upstream != "" {
		res, err := tx.Exec("INSERT OR IGNORE INTO event_seen VALUES(?,?)", id, s.Upstream)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		// A known event cannot change an active baseline. A new grant still
		// needs its baseline, and unchanged refreshes advance the time watermark.
		if n == 0 && allowed && s.State != prev {
			return nil
		}
	}
	if s.Authorized && allowed && s.State != prev {
		seq++
		point := fmt.Sprint(seq)
		source := key(id, point, s.Upstream)
		if s.WorkItemID != "" {
			if _, err = tx.Exec("INSERT INTO event_work VALUES(?,?)", source, s.WorkItemID); err != nil {
				return err
			}
		}
		if _, err = tx.Exec(`INSERT INTO schedule(provider_id,source_type,source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) VALUES(?,?,?,'change','external',?,?,?,?,?)`, s.ProviderID, s.SourceType, source, id, seq, s.State, point, s.Observed.Unix()); err != nil {
			return err
		}
	} else if allowed != s.Authorized {
		seq++
	}
	_, err = tx.Exec("INSERT OR REPLACE INTO event_cursor VALUES(?,?,?,?,?)", id, s.State, seq, s.Authorized, observed)
	return err
}

type Organization struct {
	Revision          int64 `json:"revision"`
	PendingRevision   int64 `json:"pendingRevision"`
	OrganizedRevision int64 `json:"organizedRevision"`
}

func (e *Engine) Organization(id string) (o Organization, err error) {
	if e.db == nil {
		return o, unavailable
	}
	err = e.db.QueryRow("SELECT revision,pending_revision,organized_revision FROM exchange WHERE id=? AND deleted=0", id).Scan(&o.Revision, &o.PendingRevision, &o.OrganizedRevision)
	if errors.Is(err, sql.ErrNoRows) {
		err = missing
	}
	return
}
func (e *Engine) SetPending(id string, expected Organization, pending bool) error {
	if e.db == nil {
		return unavailable
	}
	res, err := e.db.Exec(`UPDATE exchange SET pending_revision=CASE WHEN ? THEN max(pending_revision,organized_revision)+1 ELSE pending_revision END,
 organized_revision=CASE WHEN ? THEN organized_revision ELSE pending_revision END
 WHERE id=? AND deleted=0 AND revision=? AND pending_revision=? AND organized_revision=?`, pending, pending, id, expected.Revision, expected.PendingRevision, expected.OrganizedRevision)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return conflict
	}
	e.Signal()
	return nil
}
