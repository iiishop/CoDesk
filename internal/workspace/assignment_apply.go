package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/events/journal"
	"slices"
)

// Validate the reviewed snapshot before the first write, including newly
// matching work or a changed person. Record parents and blockers first so
// the shared reverse journal can safely remove dependents first.
func (s *Service) applyAssignment(tx *sql.Tx, b Batch, q Review) (Batch, error) {
	if len(q.Skip) != 0 || len(q.Resolutions) != 0 {
		return b, ErrConflict
	}
	var rows []AssignmentRow
	for _, i := range b.Items {
		if i.Assignment == nil {
			return b, ErrConflict
		}
		row := *i.Assignment
		row.Roles = slices.Clone(row.Roles)
		row.Waits = slices.Clone(row.Waits)
		rows = append(rows, row)
	}
	checked, e := prepareAssignment(tx, b, rows)
	if e != nil {
		return b, e
	}
	raw, e := json.Marshal(checked)
	if e != nil || sum(raw) != b.Digest {
		return b, ErrConflict
	}
	event, e := journal.BatchEvent(tx, b.ID, b.Rev+1, "applied", b.Digest)
	if e != nil {
		return b, e
	}
	byID := map[string]AssignmentRow{}
	ids := map[string]string{}
	for _, r := range rows {
		byID[r.ID] = r
	}
	var create func(string) error
	create = func(key string) error {
		if key == "" || ids[key] != "" {
			return nil
		}
		r := byID[key]
		if !r.Selected || len(r.Matches) > 0 && !r.Distinct {
			return ErrConflict
		}
		if e := create(r.Parent); e != nil {
			return e
		}
		for _, blocker := range r.BlockedBy {
			if e := create(blocker); e != nil {
				return e
			}
		}
		id := ids[r.Parent]
		if r.Kind != "check" {
			id = rand.Text()
			var owner string
			for _, role := range r.Roles {
				if role.Role == "owner" && role.Entity != nil {
					owner = role.Entity.ID
					break
				}
			}
			stamp := now()
			if _, e := tx.Exec(`INSERT INTO work_item VALUES(?,1,?,'','',nullif(?,''),'todo','none',?,?,0)`, id, r.Title, owner, stamp, stamp); e != nil {
				return e
			}
			for _, blocker := range r.BlockedBy {
				if _, e := tx.Exec("INSERT INTO blocked_by VALUES(?,?)", id, ids[blocker]); e != nil {
					return e
				}
			}
			ref := Ref{"work_item", id, 1}
			if e := s.refreshIndex(tx, ref); e != nil {
				return e
			}
			if _, e := tx.Exec("INSERT INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM work_slots WHERE subject_id=?", id); e != nil {
				return e
			}
			if e := recordDelta(tx, b.ID, event, key, ref, "{}", r); e != nil {
				return e
			}
			linked := map[string]bool{}
			for _, w := range r.Waits {
				if !w.Link || linked[w.Promise.ID] {
					continue
				}
				linked[w.Promise.ID] = true
				link := rand.Text()
				if _, e := tx.Exec("INSERT INTO object_link(id,source_kind,source_id,source_revision,target_kind,target_id,target_revision,role) VALUES(?,'work_item',?,1,'commitment',?,?,'related')", link, id, w.Promise.ID, w.Promise.Revision); e != nil {
					return e
				}
				if e := recordDelta(tx, b.ID, event, "@"+link, Ref{"object_link", link, 1}, "{}", LinkDraft{ref, *w.Promise, "related"}); e != nil {
					return e
				}
			}
		}
		ids[key] = id
		_, e := tx.Exec("INSERT INTO assignment_line(batch,row_id,work,parent) VALUES(?,?,?,nullif(?,''))", b.ID, key, id, ids[r.Parent])
		return e
	}
	for _, r := range rows {
		decision := "skipped"
		if r.Selected {
			if e = create(r.ID); e != nil {
				return b, e
			}
			decision = "applied"
		}
		if e = journal.BatchTrace(tx, event, "assignment", ids[r.ID], decision); e != nil {
			return b, e
		}
		if _, e = tx.Exec("UPDATE proposal_item SET decision=? WHERE batch=? AND id=?", decision, b.ID, r.ID); e != nil {
			return b, e
		}
	}
	if len(ids) == 0 {
		return b, ErrConflict
	}
	if _, e = tx.Exec("UPDATE proposal_batch SET rev=rev+1,state='applied' WHERE id=?", b.ID); e != nil {
		return b, e
	}
	return loadBatch(tx, b.ID)
}

func (s *Service) AssignmentDetails() ([]AssignmentDetail, error) {
	return browse(s, `SELECT l.batch,a.message,a.task,m.body,m.recorded_at,a.zone,a.intent,l.work,l.revision,l.data,l.checked
 FROM assignment_live l JOIN assignment_source a ON a.batch=l.batch JOIN conversation_message m ON m.id=a.source
 ORDER BY a.rowid DESC,l.ordinal`, func(row *sql.Rows) (d AssignmentDetail, e error) {
		var raw string
		src := &d.Source
		d.Work.Kind = "work_item"
		e = row.Scan(&d.BatchID, &src.MessageID, &src.Task, &src.Body, &src.At, &src.Zone, &src.Intent, &d.Work.ID, &d.Work.Revision, &raw, &d.Checked)
		if e == nil {
			e = json.Unmarshal([]byte(raw), &d.Row)
		}
		return
	})
}

func (s *Service) CheckAssignment(work Ref, rowID string, checked bool) error {
	return s.transaction(func(tx *sql.Tx) error {
		if work.Kind != "work_item" {
			return ErrConflict
		}
		if e := s.check(tx, work); e != nil {
			return e
		}
		var prior bool
		if e := tx.QueryRow("SELECT checked FROM assignment_live WHERE work=? AND row_id=? AND data->>'$.kind'='check'", work.ID, rowID).Scan(&prior); e != nil {
			return e
		}
		if prior == checked {
			return nil
		}
		if _, e := tx.Exec("UPDATE assignment_line SET checked=? WHERE work=? AND row_id=?", checked, work.ID, rowID); e != nil {
			return e
		}
		if _, e := tx.Exec("UPDATE work_item SET revision=revision+1,updated_at=? WHERE id=?", now(), work.ID); e != nil {
			return e
		}
		return s.refreshIndex(tx, work)
	})
}

func assignmentSnapshot(tx *sql.Tx, id string) (string, error) {
	var current string
	e := tx.QueryRow(`SELECT json_object('title',title,'goal',goal,'acceptance',acceptance,'ownerId',owner_id,'status',status,'priority',priority,
 'blockedBy',(SELECT json_group_array(blocker ORDER BY blocker) FROM blocked_by WHERE item=w.id),
 'checks',(SELECT json_group_object(data->>'$.title',checked ORDER BY ordinal) FROM assignment_live WHERE work=w.id AND data->>'$.kind'='check'))
 FROM work_item w WHERE id=? AND deleted=0`, id).Scan(&current)
	return current, e
}
