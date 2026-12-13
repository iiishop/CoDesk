package workspace

import (
	"database/sql"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
)

func (s *Service) EditAssignment(q AssignmentEdit) (Batch, error) {
	return s.command("assignment-edit", q.OperationID, q, func(tx *sql.Tx) (Batch, error) {
		b, e := loadBatch(tx, q.BatchID)
		if e != nil {
			return b, e
		}
		if b.AssignmentSource == nil || b.State != "pending" || b.Rev != q.Rev || b.Digest != q.Digest || len(q.Rows) != len(b.Items) {
			return b, ErrConflict
		}
		if e = s.checkAssignmentPermission(tx, b.ID, false); e != nil {
			return b, e
		}
		return s.writeAssignment(tx, b, q.Rows, false)
	})
}

func (s *Service) writeAssignment(tx *sql.Tx, b Batch, rows []AssignmentRow, recheck bool) (Batch, error) {
	items, e := s.prepareAssignment(tx, b, rows, recheck)
	if e != nil {
		return Batch{}, e
	}
	raw, e := json.Marshal(items)
	if e != nil || len(raw) > 60000 {
		return Batch{}, ErrConflict
	}
	if _, e = tx.Exec("DELETE FROM proposal_item WHERE batch=?", b.ID); e != nil {
		return Batch{}, e
	}
	for pos, item := range items {
		data, e := json.Marshal(item)
		if e != nil {
			return Batch{}, e
		}
		if _, e = tx.Exec("INSERT INTO proposal_item VALUES(?,?,?,?,'pending')", b.ID, item.ID, pos, string(data)); e != nil {
			return Batch{}, e
		}
	}
	if _, e = tx.Exec("UPDATE proposal_batch SET rev=rev+1,digest=? WHERE id=?", sum(raw), b.ID); e != nil {
		return Batch{}, e
	}
	return loadBatch(tx, b.ID)
}

func validDay(day string) bool {
	_, e := time.Parse(time.DateOnly, day)
	return day == "" || e == nil
}

func (s *Service) prepareAssignment(tx *sql.Tx, b Batch, rows []AssignmentRow, recheck bool) ([]BatchItem, error) {
	if len(rows) == 0 || len(rows) > 64 {
		return nil, ErrConflict
	}
	src := b.AssignmentSource
	at, e := time.Parse(time.RFC3339Nano, src.At)
	if e != nil {
		return nil, e
	}
	loc, e := time.LoadLocation(src.Zone)
	if e != nil {
		return nil, e
	}
	at = at.In(loc)
	old := map[string]*AssignmentRow{}
	for _, item := range b.Items {
		old[item.ID] = item.Assignment
	}
	existing, e := assignmentCandidates(tx)
	if e != nil {
		return nil, e
	}
	refs := make([]access.Ref, 0, len(existing))
	for _, m := range existing {
		refs = append(refs, access.Ref{Kind: m.Ref.Kind, ID: m.Ref.ID, Revision: m.Ref.Revision})
	}
	if e = s.authorizeWork(tx, refs, access.Read); e != nil {
		return nil, e
	}
	first := b.Rev == 0
	var items []BatchItem
	for i := range rows {
		r := &rows[i]
		prior := old[r.ID]
		if !first && (prior == nil || prior.Quote != r.Quote) {
			return nil, ErrConflict
		}
		r.Title = strings.TrimSpace(r.Title)
		if !logical(r.ID) || strings.HasPrefix(r.ID, "@") || !required(r.Title, 512) || !required(r.Quote, 16000) || !strings.Contains(src.Body, r.Quote) || len(r.Deliverable) > 4096 || strings.ContainsRune(r.Title+r.Deliverable, 0) {
			return nil, ErrConflict
		}
		if first {
			r.Selected = src.Intent == "assignment"
			r.Due = assignmentDay(at, r.Due, r.Quote, src.Body)
			r.Distinct = false
		}
		if !first && (r.Change == nil) != (prior.Change == nil) {
			return nil, ErrConflict
		}
		if r.Change != nil {
			if e = prepareChange(tx, b, r, prior, at, recheck); e != nil {
				return nil, e
			}
			if !r.Distinct {
				items = append(items, BatchItem{ID: r.ID, Kind: "assignment", Title: r.Title, Assignment: r})
				continue
			}
		}
		if !validDay(r.Due) || len(r.Roles) > 64 || len(r.Waits) > 64 {
			return nil, ErrConflict
		}
		for j := range r.Roles {
			role := &r.Roles[j]
			if e = resolveRole(tx, role, *src, first); e != nil {
				return nil, e
			}
		}
		for j := range r.Waits {
			w := &r.Waits[j]
			if !required(w.Body, 4096) || !required(w.Quote, 16000) || !strings.Contains(src.Body, w.Quote) {
				return nil, ErrConflict
			}
			w.Person.Role = "waiting"
			if e = resolveRole(tx, &w.Person, *src, first); e != nil {
				return nil, e
			}
			if first {
				w.Expected = assignmentDay(at, w.Expected, w.Quote, src.Body)
				w.Status = "waiting"
				w.Link = false
			}
			if w.Status != "waiting" || !validDay(w.Expected) {
				return nil, ErrConflict
			}
			w.Promise, e = matchPromise(tx, *src, *w, loc)
			if e != nil {
				return nil, e
			}
			if !first && (j >= len(prior.Waits) || !sameWait(prior.Waits[j], *w)) {
				w.Link = false
				w.Promise = nil
			}
			if w.Link && w.Promise == nil {
				return nil, ErrConflict
			}
		}
		if r.Change == nil {
			r.Matches = nil
		}
		if r.Kind != "check" && r.Change == nil {
			r.Matches = similarWork(existing, *r)
			if prior != nil && (prior.Title != r.Title || prior.Deliverable != r.Deliverable || !reflect.DeepEqual(prior.Matches, r.Matches)) {
				r.Distinct = false
			}
		}
		items = append(items, BatchItem{ID: r.ID, Kind: "assignment", Title: r.Title, Assignment: r})
	}
	targets := map[string]bool{}
	for _, r := range rows {
		if r.Selected && r.Change != nil && !r.Distinct && r.Change.Target != nil {
			id := r.Change.Target.ID
			if targets[id] {
				return nil, ErrConflict
			}
			targets[id] = true
		}
	}
	if e = assignmentGraph(rows); e != nil {
		return nil, e
	}
	return items, nil
}

func assignmentGraph(rows []AssignmentRow) error {
	nodes := map[string]AssignmentRow{}
	for _, r := range rows {
		if _, ok := nodes[r.ID]; ok {
			return ErrConflict
		}
		switch r.Kind {
		case "work":
			if r.Parent != "" {
				return ErrConflict
			}
		case "check":
			if len(r.BlockedBy)+len(r.Roles)+len(r.Waits) > 0 || r.Due != "" || r.Deliverable != "" {
				return ErrConflict
			}
			fallthrough
		case "child":
			if r.Parent == "" {
				return ErrConflict
			}
		default:
			return ErrConflict
		}
		nodes[r.ID] = r
	}
	visited := map[string]bool{}
	var visit func(string) error
	visit = func(id string) error {
		if done, seen := visited[id]; seen {
			if !done {
				return ErrConflict
			}
			return nil
		}
		visited[id] = false
		r := nodes[id]
		edges := slices.Clone(r.BlockedBy)
		if r.Parent != "" {
			edges = append(edges, r.Parent)
		}
		seen := map[string]bool{}
		for i, key := range edges {
			target, ok := nodes[key]
			if !ok || target.Kind == "check" || r.Selected && !target.Selected || i < len(r.BlockedBy) && seen[key] {
				return ErrConflict
			}
			seen[key] = true
			if e := visit(key); e != nil {
				return e
			}
		}
		visited[id] = true
		return nil
	}
	for id := range nodes {
		if e := visit(id); e != nil {
			return e
		}
	}
	return nil
}

func resolveRole(tx *sql.Tx, r *AssignmentRole, src AssignmentSource, first bool) error {
	switch r.Role {
	case "owner", "assignor", "collaborator", "waiting", "reporter", "acceptor":
	default:
		return ErrConflict
	}
	if !logical(r.Name) {
		return ErrConflict
	}
	if first {
		if r.Name != "我" && !strings.Contains(src.Body, r.Name) {
			return ErrConflict
		}
		r.Entity = nil
	}
	r.Candidates = nil
	if r.Name == "我" {
		if r.Entity != nil {
			return ErrConflict
		}
		return nil
	}
	rows, e := tx.Query(`SELECT id,revision FROM entity e WHERE deleted=0 AND redirect_to IS NULL AND kind<>'topic'
 AND (name=?1 OR EXISTS(SELECT 1 FROM entity_affiliation WHERE entity_id=e.id AND title=?1 AND valid_from<>'' AND valid_from<=?2 AND (valid_to>?2 OR valid_to='' AND is_current))
 OR EXISTS(SELECT 1 FROM entity_alias WHERE entity_id=e.id AND alias=?1 AND valid_from<=?2 AND (valid_to='' OR valid_to>?2))) ORDER BY id`, r.Name, src.At)
	if e != nil {
		return e
	}
	r.Candidates, e = collect(rows, func(row *sql.Rows) (ref Ref, e error) {
		ref.Kind = "entity"
		e = row.Scan(&ref.ID, &ref.Revision)
		return
	})
	if e != nil {
		return e
	}
	if first && len(r.Candidates) == 1 {
		r.Entity = &r.Candidates[0]
	}
	if r.Entity != nil && !slices.Contains(r.Candidates, *r.Entity) {
		return ErrConflict
	}
	return nil
}

func sameWait(a, b AssignmentWait) bool {
	return a.Body == b.Body && a.Expected == b.Expected && a.Quote == b.Quote && a.Person.Name == b.Person.Name && reflect.DeepEqual(a.Person.Entity, b.Person.Entity) && reflect.DeepEqual(a.Promise, b.Promise)
}

func matchPromise(tx *sql.Tx, src AssignmentSource, w AssignmentWait, loc *time.Location) (*Ref, error) {
	if w.Person.Entity == nil || !strings.Contains(w.Quote, w.Body) || uncertain.MatchString(src.Body) || inquiry.MatchString(src.Body) || src.Intent == "discussion" {
		return nil, nil
	}
	supported := false
	for _, part := range classifyCapture(src.Body).assertions {
		if strings.Contains(part, w.Quote) && matchesPromise(part, w.Person.Name, "我", w.Quote) {
			supported = true
		}
	}
	if !supported {
		return nil, nil
	}
	rows, e := tx.Query(`SELECT c.id,c.revision,c.due_at FROM commitment c JOIN entity p ON p.id=c.promisee_id
 WHERE c.promisor_id=? AND p.name='我' AND p.deleted=0 AND p.redirect_to IS NULL AND c.deleted=0 AND c.status='agreed' AND c.body=?`, w.Person.Entity.ID, w.Body)
	if e != nil {
		return nil, e
	}
	type candidate struct {
		ref Ref
		due string
	}
	found, e := collect(rows, func(row *sql.Rows) (x candidate, e error) {
		x.ref.Kind = "commitment"
		e = row.Scan(&x.ref.ID, &x.ref.Revision, &x.due)
		return
	})
	if e != nil || len(found) != 1 {
		return nil, e
	}
	if found[0].due != "" {
		at, e := time.Parse(time.RFC3339Nano, found[0].due)
		if e != nil || at.In(loc).Format(time.DateOnly) != w.Expected {
			return nil, nil
		}
	}
	return &found[0].ref, nil
}

func assignmentCandidates(tx *sql.Tx) ([]AssignmentMatch, error) {
	rows, e := tx.Query(`SELECT w.id,w.revision,w.title,coalesce(l.data->>'$.due',''),coalesce(l.data->>'$.deliverable',''),
 coalesce((SELECT value->>'$.name' FROM json_each(l.data,'$.roles') WHERE value->>'$.role'='assignor' LIMIT 1),'')
 FROM work_item w LEFT JOIN assignment_live l ON l.work=w.id AND l.data->>'$.kind'<>'check'
 WHERE w.deleted=0 ORDER BY w.id`)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(row *sql.Rows) (m AssignmentMatch, e error) {
		m.Ref.Kind = "work_item"
		e = row.Scan(&m.Ref.ID, &m.Ref.Revision, &m.Title, &m.Due, &m.Deliverable, &m.Assignor)
		return
	})
}

func similarWork(existing []AssignmentMatch, r AssignmentRow) []AssignmentMatch {
	var matches []AssignmentMatch
	b := normalized(r.Title)
	for _, m := range existing {
		a := normalized(m.Title)
		switch {
		case strings.Contains(a, b) || strings.Contains(b, a):
			m.Reason = "标题相同或包含"
		case r.Deliverable != "" && (r.Deliverable == m.Deliverable || strings.Contains(m.Title, r.Deliverable)):
			m.Reason = "交付物相同"
		case commonPhrase(a, b):
			m.Reason = "标题关键词重合"
		}
		if m.Reason != "" {
			matches = append(matches, m)
		}
	}
	return matches
}
func commonPhrase(a, b string) bool {
	runes := []rune(a)
	for i := 3; i <= len(runes); i++ {
		if strings.Contains(b, string(runes[i-3:i])) {
			return true
		}
	}
	return false
}
