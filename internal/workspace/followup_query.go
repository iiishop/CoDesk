package workspace

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
)

func (s *Service) AssignmentDetails() ([]AssignmentDetail, error) {
	return s.assignmentDetails("", time.Now(), true)
}
func (s *Service) QueryAssignments(query, day string) ([]AssignmentDetail, error) {
	today, e := time.Parse(time.DateOnly, day)
	if e != nil {
		return nil, ErrConflict
	}
	return s.assignmentDetails(strings.TrimSpace(query), today, false)
}
func (s *Service) assignmentDetails(query string, today time.Time, includeChecks bool) (out []AssignmentDetail, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		rows, e := tx.Query(`SELECT l.batch,a.message,a.task,m.body,m.recorded_at,a.zone,a.intent,l.work,l.revision,l.data,l.title,w.status,l.checked
 FROM assignment_live l JOIN assignment_source a ON a.batch=l.batch JOIN conversation_message m ON m.id=a.source
 JOIN work_item w ON l.work=w.id WHERE ? OR l.data->>'$.kind'<>'check' ORDER BY a.rowid DESC,l.ordinal`, includeChecks)
		if e != nil {
			return e
		}
		details, e := collect(rows, func(row *sql.Rows) (d AssignmentDetail, e error) {
			var raw, title string
			src := &d.Source
			d.Work.Kind = "work_item"
			if e = row.Scan(&d.BatchID, &src.MessageID, &src.Task, &src.Body, &src.At, &src.Zone, &src.Intent, &d.Work.ID, &d.Work.Revision, &raw, &title, &d.Status, &d.Checked); e == nil {
				e = json.Unmarshal([]byte(raw), &d.Row)
				if d.Row.Kind != "check" {
					d.Row.Title = title
				}
			}
			return
		})
		if e != nil {
			return e
		}
		refs := make([]access.Ref, 0, len(details))
		for _, d := range details {
			refs = append(refs, access.Ref{Kind: "work_item", ID: d.Work.ID, Revision: d.Work.Revision})
		}
		if e = s.authorizeWork(tx, refs, access.Read); e != nil {
			return e
		}
		for _, d := range details {
			if d.Row.Kind == "check" {
				out = append(out, d)
				continue
			}
			if e = assignmentFacts(tx, &d, today); e != nil {
				return e
			}
			if matchesQuestion(d, query) {
				out = append(out, d)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return
}

func assignmentFacts(tx *sql.Tx, d *AssignmentDetail, today time.Time) error {
	rows, e := tx.Query(`SELECT e.batch,a.message,a.task,m.body,m.recorded_at,a.zone,a.intent,e.revision,e.at,e.delta,e.reverted,p.state
 FROM assignment_event e JOIN assignment_source a USING(batch) JOIN conversation_message m ON m.id=a.source JOIN proposal_batch p ON p.id=e.batch WHERE work=? ORDER BY revision`, d.Work.ID)
	if e != nil {
		return e
	}
	add := func(k string) {
		if !slices.Contains(d.Flags, k) {
			d.Flags = append(d.Flags, k)
		}
	}
	d.History, e = collect(rows, func(row *sql.Rows) (v AssignmentEvent, e error) {
		var raw, state string
		src := &v.Source
		if e = row.Scan(&v.BatchID, &src.MessageID, &src.Task, &src.Body, &src.At, &src.Zone, &src.Intent, &v.Revision, &v.At, &raw, &v.Reverted, &state); e != nil {
			return
		}
		if e = json.Unmarshal([]byte(raw), &v.Change); e == nil && state == "applied" {
			switch v.Change.Kind {
			case "executed", "delivered", "reported", "accepted", "decision":
				add(v.Change.Kind)
			}
		}
		return
	})
	if e != nil {
		return e
	}
	if d.Status == "done" {
		add("completed")
	}
	for _, p := range d.Row.Roles {
		if p.Role == "owner" && p.Name == "我" {
			add("mine")
		}
		if p.Role == "assignor" && p.Name != "我" {
			add("assigned")
		}
	}
	for _, w := range d.Row.Waits {
		if w.Status == "waiting" || w.Status == "partial" {
			add("waiting")
		}
	}
	var mine bool
	if e = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM commitment c JOIN entity p ON c.promisor_id=p.id
 WHERE c.status='agreed' AND c.deleted=0 AND p.name='我' AND p.deleted=0 AND p.redirect_to IS NULL
 AND c.id IN (SELECT target_id FROM object_link WHERE source_kind='work_item' AND source_id=?1 AND target_kind='commitment' AND role='related'
 UNION SELECT source_id FROM object_link WHERE target_kind='work_item' AND target_id=?1 AND source_kind='commitment' AND role='related'))`, d.Work.ID).Scan(&mine); e != nil {
		return e
	}
	if mine {
		add("promises")
	}
	if roleName(d.Row, "reporter") != "" && !slices.Contains(d.Flags, "reported") {
		add("report")
	}
	if d.Status != "done" && d.Status != "cancelled" && d.Row.Due >= today.Format(time.DateOnly) && d.Row.Due <= today.AddDate(0, 0, 7).Format(time.DateOnly) {
		add("near")
	}
	return nil
}

func matchesQuestion(d AssignmentDetail, q string) bool {
	has := func(key string) bool { return slices.Contains(d.Flags, key) }
	if q == "" || has(q) {
		return true
	}
	q = strings.ReplaceAll(q, " ", "")
	switch {
	case strings.Contains(q, "交办"):
		name, _, _ := strings.Cut(q, "交办")
		name = strings.TrimPrefix(name, "哪些是")
		if name == "" || name == "谁" || name == "他人" {
			return has("assigned")
		}
		for _, p := range d.Row.Roles {
			if p.Role == "assignor" && name == p.Name {
				return true
			}
		}
	case strings.Contains(q, "回复"):
		_, name, _ := strings.Cut(q, "等")
		name, _, _ = strings.Cut(name, "回复")
		name = strings.TrimPrefix(name, "待")
		if name == "" || name == "谁" {
			return has("waiting")
		}
		for _, w := range d.Row.Waits {
			if w.Person.Name == name && w.Status != "replied" {
				return true
			}
		}
	case strings.Contains(q, "汇报"):
		if strings.Contains(q, "做完") || strings.Contains(q, "完成") {
			return has("completed") && has("report")
		}
		return has("report")
	case strings.Contains(q, "承诺"):
		return has("promises")
	case strings.Contains(q, "临近") || strings.Contains(q, "临期"):
		return has("near")
	case strings.Contains(q, "待决策"):
		return has("decision")
	case strings.Contains(q, "我的事项"):
		return has("mine")
	}
	return false
}
