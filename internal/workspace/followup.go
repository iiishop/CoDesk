package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
)

// Always check local access. A model-derived proposal also carries its
// original processing grant. Only explicit re-review can renew that grant.
func (s *Service) checkAssignmentPermission(tx *sql.Tx, id string, renew bool) error {
	var version, channel string
	ref := access.Ref{Kind: "conversation_message", Revision: 1}
	e := tx.QueryRow(`SELECT coalesce(p.version,''),coalesce(p.channel,''),a.source
 FROM assignment_source a LEFT JOIN assignment_permission p USING(batch) WHERE a.batch=?`, id).Scan(&version, &channel, &ref.ID)
	if e != nil {
		return access.ErrRestricted
	}
	if channel == "" {
		_, e = access.New(s.db, adapters()).AuthorizeTx(s.ctx, tx, access.Request{Action: access.Read}, []access.Ref{ref})
		return e
	}
	g := access.New(s.db, adapters(), access.Channel{ID: channel})
	q := access.Request{Action: access.Private, Channel: channel}
	if !renew {
		return g.CheckTx(s.ctx, tx, q, ref, version)
	}
	current, e := g.AuthorizeTx(s.ctx, tx, q, []access.Ref{ref})
	if e != nil {
		return e
	}
	_, e = tx.Exec("UPDATE assignment_permission SET version=? WHERE batch=?", current, id)
	return e
}

func (s *Service) authorizeWork(tx *sql.Tx, refs []access.Ref, action access.Action) error {
	_, e := access.New(s.db, adapters()).AuthorizeTx(s.ctx, tx, access.Request{Action: action}, refs)
	return e
}

func (s *Service) ProposeChange(operationID string, change AssignmentChange, evidence string) (Batch, error) {
	return s.command("assignment-manual", operationID, struct {
		Change   AssignmentChange
		Evidence string
	}{change, evidence}, func(tx *sql.Tx) (Batch, error) {
		if change.Target == nil || !required(evidence, 16000) {
			return Batch{}, ErrConflict
		}
		if e := s.authorizeWork(tx, []access.Ref{{Kind: "work_item", ID: change.Target.ID, Revision: change.Target.Revision}}, access.Write); e != nil {
			return Batch{}, e
		}
		d, e := currentAssignment(tx, *change.Target)
		if e != nil {
			return Batch{}, e
		}
		id := rand.Text()
		src := AssignmentSource{MessageID: id, Task: id, At: now(), Zone: "UTC", Body: evidence, Intent: "manual"}
		b := Batch{ID: rand.Text(), Task: id, AssignmentSource: &src}
		if _, e = tx.Exec("INSERT INTO conversation_message VALUES(?,?,0,?,?)", id, id, evidence, src.At); e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO proposal_batch VALUES(?,?,'assignment',0,'pending','',NULL)", b.ID, id); e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO assignment_source VALUES(?,?,?,?,?,?,?)", id, id, id, id, src.Zone, src.Intent, b.ID); e != nil {
			return b, e
		}
		return s.writeAssignment(tx, b, []AssignmentRow{{ID: "change", Title: d.Row.Title, Kind: "work", Quote: evidence, Change: &change}}, false)
	})
}

func (s *Service) RecheckAssignment(operationID, batchID string, rev int64, digest string) (Batch, error) {
	return s.command("assignment-recheck", operationID, Review{ID: batchID, Rev: rev, Digest: digest}, func(tx *sql.Tx) (Batch, error) {
		b, e := loadBatch(tx, batchID)
		if e != nil {
			return b, e
		}
		if b.AssignmentSource == nil || b.State != "pending" || b.Rev != rev || b.Digest != digest {
			return b, ErrConflict
		}
		if e = s.checkAssignmentPermission(tx, b.ID, true); e != nil {
			return b, e
		}
		var rows []AssignmentRow
		for _, i := range b.Items {
			r := *i.Assignment
			r.Selected = false
			if r.Change != nil && !r.Distinct {
				c := *r.Change
				r.Change = &c
			}
			rows = append(rows, r)
		}
		return s.writeAssignment(tx, b, rows, true)
	})
}

func roleName(r AssignmentRow, kind string) string {
	var names []string
	for _, p := range r.Roles {
		if p.Role == kind {
			names = append(names, p.Name)
		}
	}
	return strings.Join(names, "、")
}

func currentAssignment(tx *sql.Tx, ref Ref) (AssignmentDetail, error) {
	var d AssignmentDetail
	var raw string
	if ref.Kind != "work_item" {
		return d, ErrConflict
	}
	e := tx.QueryRow(`SELECT l.data,l.title,w.status FROM assignment_live l JOIN work_item w ON l.work=w.id WHERE work=? AND l.revision=? AND data->>'$.kind'<>'check'`, ref.ID, ref.Revision).Scan(&raw, &d.Row.Title, &d.Status)
	if errors.Is(e, sql.ErrNoRows) {
		return d, ErrConflict
	}
	if e != nil {
		return d, e
	}
	title := d.Row.Title
	e = json.Unmarshal([]byte(raw), &d.Row)
	d.Row.Title = title
	d.Work = ref
	return d, e
}

// A wait index belongs to one work revision. Never pick the first of
// several open matches, even when the client supplied a default index.
func matchOpenWait(waits []AssignmentWait, quote string) (int, string) {
	index, reason := -1, ""
	for i, w := range waits {
		if w.Status == "replied" || !(strings.Contains(quote, w.Person.Name) || strings.Contains(quote, w.Body)) {
			continue
		}
		if index >= 0 {
			return -1, "多条等待匹配，请选择"
		}
		index, reason = i, "等待 "+w.Person.Name+" · "+w.Body
	}
	return index, reason
}

func changeMatches(tx *sql.Tx, r AssignmentRow, src AssignmentSource) (out []AssignmentMatch, err error) {
	rows, e := tx.Query(`SELECT l.work,l.revision,l.title,l.data,a.session=(SELECT session FROM assignment_source WHERE task=?) FROM assignment_live l JOIN assignment_source a ON l.batch=a.batch WHERE data->>'$.kind'<>'check' ORDER BY l.work`, src.Task)
	if e != nil {
		return nil, e
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	var matches, other []AssignmentMatch
	for rows.Next() {
		var m AssignmentMatch
		var raw string
		var same bool
		var old AssignmentRow
		if e = rows.Scan(&m.Ref.ID, &m.Ref.Revision, &m.Title, &raw, &same); e != nil {
			return nil, e
		}
		if e = json.Unmarshal([]byte(raw), &old); e != nil {
			return nil, e
		}
		m.Ref.Kind = "work_item"
		m.Due = old.Due
		m.Deliverable = old.Deliverable
		m.Assignor = roleName(old, "assignor")
		c := r.Change
		switch {
		case src.Intent == "manual":
			if c.Target == nil || m.Ref.ID != c.Target.ID {
				continue
			}
			m.Reason = "事项详情"
		case c.Kind == "partial" || c.Kind == "reply":
			_, m.Reason = matchOpenWait(old.Waits, r.Quote)
			if m.Reason == "" {
				continue
			}
		case m.Assignor != "" && strings.Contains(r.Quote, m.Assignor):
			m.Reason = "交办人 " + m.Assignor
		case m.Deliverable != "" && strings.Contains(r.Quote, m.Deliverable):
			m.Reason = "交付物 " + m.Deliverable
		case len(similarWork([]AssignmentMatch{m}, r)) > 0:
			m.Reason = "标题相似"
		case same:
			m.Reason = "同一对话"
			other = append(other, m)
			continue
		default:
			continue
		}
		if same {
			m.Reason += " · 同一对话"
		}
		matches = append(matches, m)
	}
	if len(matches) == 0 {
		matches = other
	}
	return matches, rows.Err()
}

// Initial waits belong to revision one. Later wait and partial events each
// append one entry, and undo restores the earlier list. Identify a slot by
// its still-applied creation snapshot, even if a replacement has identical text.
func verifyManualWait(tx *sql.Tx, prior AssignmentChange, target Ref, current AssignmentWait) error {
	base := prior.Target
	if base == nil || base.Kind != target.Kind || base.ID != target.ID || base.Revision >= target.Revision {
		return ErrConflict
	}
	rows, e := tx.Query(`SELECT v.rev, CASE WHEN v.rev=1 THEN v.snapshot ELSE v.snapshot->'$.row' END
 FROM object_version v JOIN proposal_batch p ON p.id=v.batch
 LEFT JOIN assignment_event a ON a.work=v.object AND a.revision=v.rev AND a.batch=v.batch
 WHERE v.kind='work_item' AND v.object=? AND p.state='applied' AND (
 (v.rev=1 AND json_array_length(v.snapshot,'$.waits')>?) OR
 (a.reverted=0 AND a.delta->>'$.kind' IN ('wait','partial')
 AND json_array_length(v.snapshot,'$.row.waits')=?))`, target.ID, prior.WaitIndex, prior.WaitIndex+1)
	if e != nil {
		return e
	}
	origins, e := collect(rows, func(row *sql.Rows) (AssignmentWait, error) {
		var rev int64
		var raw string
		var original AssignmentRow
		if err := row.Scan(&rev, &raw); err != nil {
			return AssignmentWait{}, err
		}
		if rev > base.Revision || json.Unmarshal([]byte(raw), &original) != nil || prior.WaitIndex >= len(original.Waits) {
			return AssignmentWait{}, ErrConflict
		}
		return original.Waits[prior.WaitIndex], nil
	})
	if e != nil {
		return e
	}
	if len(origins) != 1 || !sameWait(origins[0], current) || origins[0].Link != current.Link {
		return ErrConflict
	}
	return nil
}

func prepareChange(tx *sql.Tx, b Batch, r *AssignmentRow, prior *AssignmentRow, at time.Time, recheck bool) error {
	c := r.Change
	src := b.AssignmentSource
	first := b.Rev == 0
	if r.Kind != "work" || r.Parent != "" || len(r.BlockedBy) > 0 || !first && c.Kind != prior.Change.Kind {
		return ErrConflict
	}
	if first {
		r.Selected = src.Intent == "manual"
		if !r.Selected {
			c.Target = nil
			c.WaitIndex = 0
			if c.Kind == "due" {
				c.Value = assignmentDay(at, c.Value, r.Quote, src.Body)
			}
			if c.Recipient != "" && !strings.Contains(r.Quote, c.Recipient) {
				c.Recipient = ""
			}
			c.Expected = assignmentDay(at, c.Expected, r.Quote, src.Body)
			if c.Kind != "due" && !strings.Contains(r.Quote, c.Value) {
				return ErrConflict
			}
		}
	}
	if !validDay(c.Expected) || len(c.Recipient) > 512 || len(c.Value) > 4096 || strings.ContainsRune(c.Value+c.Recipient, 0) {
		return ErrConflict
	}
	if !r.Distinct {
		r.Waits = nil
		r.Deliverable = ""
		r.Due = ""
		if first || c.Kind != "owner" {
			r.Roles = nil
		}
	}
	c.Before = ""
	c.Dependencies = nil
	var e error
	if r.Distinct {
		if c.Target != nil || first {
			return ErrConflict
		}
		r.Matches = prior.Matches
		return nil
	}
	r.Matches, e = changeMatches(tx, *r, *src)
	if e != nil {
		return e
	}
	if first || recheck {
		if src.Intent != "manual" {
			c.Target = nil
		}
		if len(r.Matches) == 1 && (recheck || src.Intent != "manual") {
			c.Target = &r.Matches[0].Ref
		}
	}
	waiting := c.Kind == "partial" || c.Kind == "reply"
	if waiting {
		c.Recipient = ""
		if c.Target == nil {
			c.WaitIndex = -1
		}
	}
	// Only RecheckAssignment may advance a manual wait proposal to a new
	// work revision. Editing the wait within the reviewed revision is allowed.
	rebasingWait := waiting && src.Intent == "manual" && !first && !sameTarget(prior.Change.Target, c.Target)
	if rebasingWait && (!recheck || c.WaitIndex < 0 || c.WaitIndex != prior.Change.WaitIndex) {
		return ErrConflict
	}
	if c.Target == nil {
		if r.Selected {
			return ErrConflict
		}
		return nil
	}
	if !slices.ContainsFunc(r.Matches, func(m AssignmentMatch) bool { return m.Ref == *c.Target }) {
		return ErrConflict
	}
	if !first && (!sameTarget(prior.Change.Target, c.Target) || prior.Change.WaitIndex != c.WaitIndex) {
		r.Selected = false
	}
	d, e := currentAssignment(tx, *c.Target)
	if e != nil {
		return e
	}
	deps, e := tx.Query(`SELECT w.id,w.revision FROM work_item w WHERE w.deleted=0 AND w.id IN (SELECT blocker FROM blocked_by WHERE item=?1 UNION SELECT parent FROM assignment_live WHERE work=?1 AND parent<>work) ORDER BY w.id`, d.Work.ID)
	if e != nil {
		return e
	}
	c.Dependencies, e = collect(deps, func(row *sql.Rows) (v Ref, e error) { v.Kind = "work_item"; e = row.Scan(&v.ID, &v.Revision); return })
	if e != nil {
		return e
	}
	if !first && !recheck && sameTarget(prior.Change.Target, c.Target) && !slices.Equal(prior.Change.Dependencies, c.Dependencies) {
		return ErrConflict
	}
	switch c.Kind {
	case "due":
		c.Before = d.Row.Due
		if !validDay(c.Value) {
			return ErrConflict
		}
	case "deliverable":
		c.Before = d.Row.Deliverable
	case "owner":
		c.Before = roleName(d.Row, "owner")
		p := AssignmentRole{Role: "owner", Name: c.Value}
		if len(r.Roles) == 1 && r.Roles[0].Name == p.Name {
			p.Entity = r.Roles[0].Entity
		}
		if e = resolveRole(tx, &p, *src, false); e != nil {
			return e
		}
		if len(p.Candidates) == 1 {
			p.Entity = &p.Candidates[0]
		}
		if len(p.Candidates) > 1 && p.Entity == nil {
			r.Selected = false
		}
		r.Roles = []AssignmentRole{p}
	case "partial", "reply":
		if src.Intent != "manual" && (first || !sameTarget(prior.Change.Target, c.Target)) {
			c.WaitIndex, _ = matchOpenWait(d.Row.Waits, r.Quote)
		}
		if c.WaitIndex < 0 && !r.Selected {
			return nil
		}
		if c.WaitIndex < 0 || c.WaitIndex >= len(d.Row.Waits) {
			return ErrConflict
		}
		w := d.Row.Waits[c.WaitIndex]
		if w.Status != "waiting" && w.Status != "partial" {
			return ErrConflict
		}
		if rebasingWait {
			if e = verifyManualWait(tx, *prior.Change, *c.Target, w); e != nil {
				return e
			}
		}
		c.Before = strings.Join([]string{w.Person.Name, w.Body, w.Expected, w.Status}, " · ")
		c.Recipient = w.Person.Name
	case "wait":
		if !logical(c.Recipient) {
			return ErrConflict
		}
	case "reported", "accepted":
		role := "reporter"
		if c.Kind == "accepted" {
			role = "acceptor"
		}
		c.Recipient = roleName(d.Row, role)
		if c.Recipient == "" && r.Selected {
			return ErrConflict
		}
	case "completed":
		c.Before = d.Status
	case "executed", "delivered", "progress", "decision":
	default:
		return ErrConflict
	}
	if label, ok := initialState[c.Kind]; ok {
		c.Before = label
		var recorded, reused bool
		if e = tx.QueryRow(`SELECT
 EXISTS(SELECT 1 FROM assignment_event e JOIN proposal_batch p ON p.id=e.batch WHERE work=?1 AND p.state='applied' AND delta->>'$.kind'=?2),
 EXISTS(SELECT 1 FROM assignment_event e JOIN assignment_source a USING(batch) JOIN conversation_message m ON m.id=a.source
 WHERE work=?1 AND delta->>'$.kind'<>'accepted' AND trim(m.body)=trim(?3))`, d.Work.ID, c.Kind, src.Body).Scan(&recorded, &reused); e != nil {
			return e
		}
		if c.Kind == "accepted" && reused && r.Selected {
			return ErrConflict
		}
		if recorded {
			if r.Selected {
				return ErrConflict
			}
			c.Before = "已记录"
		}
	}
	if c.Kind != "wait" && c.Kind != "partial" {
		c.Expected = ""
	}
	if c.Kind != "wait" && c.Kind != "partial" && c.Kind != "reply" && c.Kind != "reported" && c.Kind != "accepted" {
		c.Recipient = ""
	}
	if r.Selected && (!required(c.Value, 4096) || c.Before == c.Value || c.Kind == "completed" && d.Status == "done") {
		return ErrConflict
	}
	return nil
}
func sameTarget(a, b *Ref) bool { return a != nil && b != nil && *a == *b }

var initialState = map[string]string{
	"executed": "执行未结束", "delivered": "未交付", "reported": "待汇报", "accepted": "待验收", "decision": "未标记待决策",
}
