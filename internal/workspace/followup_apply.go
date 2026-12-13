package workspace

import (
	"database/sql"
	"encoding/json"
	"slices"
)

// Preserve the old line separately from the immutable creation proposal.
type lineSnapshot struct {
	Row    AssignmentRow `json:"row"`
	Status string        `json:"status"`
	Owner  string        `json:"ownerId"`
}

func lineAt(tx *sql.Tx, ref Ref) (lineSnapshot, error) {
	d, e := currentAssignment(tx, ref)
	v := lineSnapshot{Row: d.Row, Status: d.Status}
	if e == nil {
		e = tx.QueryRow("SELECT coalesce(owner_id,'') FROM work_item WHERE id=?", ref.ID).Scan(&v.Owner)
	}
	return v, e
}

func (s *Service) applyChange(tx *sql.Tx, b Batch, event string, r AssignmentRow) error {
	c := *r.Change
	ref := *c.Target
	v, e := lineAt(tx, ref)
	if e != nil {
		return e
	}
	before, e := json.Marshal(v)
	if e != nil {
		return e
	}
	switch c.Kind {
	case "owner":
		v.Row.Roles = slices.DeleteFunc(v.Row.Roles, func(p AssignmentRole) bool { return p.Role == "owner" })
		v.Row.Roles = append(v.Row.Roles, r.Roles[0])
		v.Owner = ""
		if p := r.Roles[0].Entity; p != nil {
			v.Owner = p.ID
		}
	case "due":
		v.Row.Due = c.Value
	case "deliverable":
		v.Row.Deliverable = c.Value
	case "completed":
		v.Status = "done"
	case "reply":
		v.Row.Waits[c.WaitIndex].Status = "replied"
	case "partial", "wait":
		person := AssignmentRole{Role: "waiting", Name: c.Recipient}
		if c.Kind == "partial" {
			w := &v.Row.Waits[c.WaitIndex]
			person = w.Person
			w.Status = "partial"
		}
		v.Row.Waits = append(v.Row.Waits, AssignmentWait{Person: person, Body: c.Value, Expected: c.Expected, Status: "waiting", Quote: r.Quote})
	}
	if e = s.saveLine(tx, b.ID, ref, v, c, false); e != nil {
		return e
	}
	ref.Revision++
	return recordDelta(tx, b.ID, event, r.ID, ref, string(before), v)
}

func (s *Service) saveLine(tx *sql.Tx, batch string, ref Ref, v lineSnapshot, c AssignmentChange, reverted bool) error {
	raw, e := json.Marshal(v.Row)
	if e != nil {
		return e
	}
	delta, e := json.Marshal(c)
	if e != nil {
		return e
	}
	var slot string
	if e = tx.QueryRow("SELECT snapshot FROM work_slots WHERE subject_id=?", ref.ID).Scan(&slot); e != nil {
		return e
	}
	stamp := now()
	var rev int64
	if e = tx.QueryRow(`UPDATE work_item SET revision=revision+1,status=?,owner_id=nullif(?,''),updated_at=? WHERE id=? AND revision=? AND deleted=0 RETURNING revision`, v.Status, v.Owner, stamp, ref.ID, ref.Revision).Scan(&rev); e != nil {
		return e
	}
	if e = tx.QueryRow("UPDATE assignment_line SET current_data=? WHERE work=? AND row_id=? RETURNING work", string(raw), ref.ID, v.Row.ID).Scan(&ref.ID); e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO assignment_event VALUES(?,?,?,?,?,?)", ref.ID, rev, batch, stamp, string(delta), reverted); e != nil {
		return e
	}
	if _, e = tx.Exec(`INSERT INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM work_slots WHERE subject_id=? AND snapshot<>?`, ref.ID, slot); e != nil {
		return e
	}
	return s.refreshIndex(tx, Ref{"work_item", ref.ID, rev})
}

// A compensation must not replace unrelated fields edited after application.
func (s *Service) restoreLine(tx *sql.Tx, batch string, ref Ref, inverse string) (string, error) {
	var old lineSnapshot
	if e := json.Unmarshal([]byte(inverse), &old); e != nil {
		return "", e
	}
	v, e := lineAt(tx, ref)
	if e != nil {
		return "", e
	}
	var raw string
	if e = tx.QueryRow("SELECT delta FROM assignment_event WHERE work=? AND batch=? AND reverted=0", ref.ID, batch).Scan(&raw); e != nil {
		return "", e
	}
	var c AssignmentChange
	if e = json.Unmarshal([]byte(raw), &c); e != nil {
		return "", e
	}
	switch c.Kind {
	case "due":
		v.Row.Due = old.Row.Due
	case "deliverable":
		v.Row.Deliverable = old.Row.Deliverable
	case "owner":
		v.Row.Roles = old.Row.Roles
		v.Owner = old.Owner
	case "completed":
		v.Status = old.Status
	case "wait", "partial", "reply":
		// Never erase a later response or renumber a still referenced wait.
		var later bool
		if e = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM assignment_event e JOIN proposal_batch p ON e.batch=p.id WHERE work=? AND revision>? AND p.state='applied' AND delta->>'$.kind' IN ('wait','partial','reply'))`, ref.ID, c.Target.Revision+1).Scan(&later); e != nil {
			return "", e
		}
		if later {
			return "", ErrConflict
		}
		v.Row.Waits = old.Row.Waits
	}
	if e = s.saveLine(tx, batch, ref, v, c, true); e != nil {
		return "", e
	}
	data, e := json.Marshal(v)
	return string(data), e
}
