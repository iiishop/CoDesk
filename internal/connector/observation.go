package connector

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
)

// Compare delivery identities and states independent of API array ordering.
// No comments, links, titles, credentials or attachment contents enter the ledger.
func observation(tx *sql.Tx, subject string, x Snapshot) (string, error) {
	parts := []string{}
	add := func(fields ...string) {
		b, err := json.Marshal(fields)
		if err != nil {
			panic(err)
		}
		parts = append(parts, string(b))
	}
	for _, r := range x.Runs {
		add("run", r.ID, r.Status)
	}
	for _, p := range x.PRs {
		add("pr", p.ID, p.State, p.Merged)
	}
	for _, a := range x.Attachments {
		add("file", a.ID)
	}
	// Comment threads are a moving window. Leaving and re-entering the
	// window says nothing about deletion or a second delivery. Use a separate
	// namespace from the source's upstream event IDs.
	files := "comment_files:" + subject
	for _, c := range x.Comments {
		for _, a := range c.Attachments {
			if _, err := tx.Exec("INSERT OR IGNORE INTO event_seen(subject_id,upstream) VALUES(?,?)", files, fmt.Sprintf("%x", sha256.Sum256([]byte(a.ID)))); err != nil {
				return "", err
			}
		}
	}
	var count int64
	if err := tx.QueryRow("SELECT count(*) FROM event_seen WHERE subject_id=?", files).Scan(&count); err != nil {
		return "", err
	}
	add("comment_files", fmt.Sprint(count))
	slices.Sort(parts)
	raw, err := json.Marshal(parts)
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(map[string]string{"status": x.Status, "delivery": fmt.Sprintf("%x", sha256.Sum256(raw))})
	return string(b), err
}

func (s *Service) persist(a *Execution, x Snapshot) error {
	return s.persistWithClock(a, x, time.Now)
}

func (s *Service) persistWithClock(a *Execution, x Snapshot, clock func() time.Time) (err error) {
	raw, err := json.Marshal(x)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	now := clock().UTC()
	wallStamp := now.Format(time.RFC3339Nano)
	cursor := ""
	if slices.Contains(s.meta.Capabilities, EmitEvents) {
		snap := events.Snapshot{ProviderID: s.meta.ProviderID, SourceType: "execution", Account: a.Target.Workspace, ID: a.IssueID, Observed: now, Authorized: true, WorkItemID: a.Request.Ref.ID}
		cursor = snap.SubjectID()
		snap.State, err = observation(tx, cursor, x)
		if err != nil {
			return err
		}
		// last_sync keeps the raw clock tick even across three or more writes.
		// Only advance the logical cursor for this execution on that exact tick.
		// A clock rollback must reach AcceptTx unchanged.
		var previous int64
		err = tx.QueryRow(`SELECT c.observed FROM event_cursor c
 JOIN external_execution e ON e.cursor_id=c.subject_id
 WHERE c.subject_id=? AND c.authorized=1 AND e.operation_id=? AND e.last_sync=?`,
			cursor, a.OperationID, wallStamp).Scan(&previous)
		if err == nil {
			snap.Observed = time.Unix(0, previous).UTC().Add(time.Nanosecond)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err = events.AcceptTx(tx, snap); err != nil {
			return err
		}
	}
	var stamp string
	err = tx.QueryRow(`UPDATE external_execution SET snapshot=?,last_sync=?,sync_error='',cursor_id=?
 WHERE operation_id=? AND external_provider=? AND item=? AND phase='linked' RETURNING last_sync`, string(raw), wallStamp, cursor, a.OperationID, s.meta.ProviderID, a.Request.Ref.ID).Scan(&stamp)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	a.LastSync = stamp
	s.engine.Signal()
	return nil
}
