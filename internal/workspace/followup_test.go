package workspace

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

const partialText = "资料到了，但还缺传感器参数，请王工明天下午补"
const moveText = "CTO 改为下周五，另准备展会材料"
const day = "2026-12-17"

func applyFollow(t *testing.T, s *Service, b Batch) Batch {
	t.Helper()
	q := reviewAssignment(b, "apply")
	got, e := s.ReviewBatch(q)
	must(t, e)
	again, e := s.ReviewBatch(q)
	must(t, e)
	if got.State != "applied" || again.Rev != got.Rev {
		t.Fatal(got)
	}
	return got
}
func facts(t *testing.T, s *Service, q string) []AssignmentDetail {
	t.Helper()
	out, e := s.QueryAssignments(q, day)
	must(t, e)
	return out
}
func TestFollowPi(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','王工')")
	must(t, e)
	a, requests := assignmentAgent(t, s)
	h, e := a.GetChatHistory()
	must(t, e)
	suggest := func(id, text string) Batch {
		t.Helper()
		must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: id, Task: id, Sender: "user", Text: text}))
		r, e := a.RecordAssignment(h.SessionID, id, "2026-12-"+id+"T01:20:00Z", "Asia/Shanghai")
		must(t, e)
		b, e := a.SuggestAssignment(grantAssignments(t, a, []access.Ref{r}))
		must(t, e)
		if len(requests) != 1 || <-requests != `["`+text+`"]` {
			t.Fatal("unexpected disclosure")
		}
		return b
	}
	applyFollow(t, s, suggest("14", assignmentText))
	b := suggest("16", partialText)
	q := editAssignment(b)
	c := q.Rows[0].Change
	if c == nil || c.Target == nil || c.Expected != day || c.Before == "" || len(facts(t, s, "waiting")[0].Row.Waits) != 1 {
		t.Fatal(q)
	}
	q.Rows[0].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	applyFollow(t, s, b)
	d := facts(t, s, "哪些事项等王工回复")[0]
	w := d.Row.Waits
	if len(w) != 2 || w[0].Status != "partial" || w[0].Expected != "2026-12-16" || w[1].Body != "传感器参数" || w[1].Expected != day || w[1].Promise != nil || w[1].Link || w[1].Status != "waiting" || len(d.History) != 1 || d.History[0].Source.Body != partialText {
		t.Fatal(d)
	}
	for kind, state := range map[string]string{"work_wait": "waiting", "work_progress": "applied"} {
		page, e := a.SearchChat(ChatQuery{Kinds: []string{kind}, States: []string{state}, Query: "传感器参数"})
		must(t, e)
		if len(page.Hits) != 1 || page.Hits[0].At == 0 || page.Hits[0].Ref.ID != d.Work.ID {
			t.Fatal(kind, page)
		}
		hit := page.Hits[0]
		v, e := a.OpenChatHit(hit.Ref, hit.Locator)
		must(t, e)
		if !strings.Contains(v.Body, "传感器参数") {
			t.Fatal(v)
		}
	}
	b = suggest("17", moveText)
	q = editAssignment(b)
	c = q.Rows[0].Change
	if c == nil || c.Target == nil || *c.Target != d.Work || c.Before != "2026-12-18" || c.Value != "2026-12-25" || len(q.Rows) != 2 {
		t.Fatal(q)
	}
	manual, e := s.ProposeChange("manual", AssignmentChange{Target: &d.Work, Kind: "due", Value: "2026-12-21"}, "手改至21日")
	must(t, e)
	q.Rows[0].Selected = true
	q.Rows[1].Selected = false
	b, e = s.EditAssignment(q)
	must(t, e)
	applyFollow(t, s, manual)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("stale apply")
	}
	b, e = s.RecheckAssignment("fresh", b.ID, b.Rev, b.Digest)
	must(t, e)
	q = editAssignment(b)
	if q.Rows[0].Selected || q.Rows[1].Selected || q.Rows[0].Change.Before != "2026-12-21" {
		t.Fatal(q)
	}
	q.Rows[0].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	b = applyFollow(t, s, b)
	d = facts(t, s, "CTO 交办了什么")[0]
	if d.Row.Due != "2026-12-25" || len(d.Row.Waits) != 2 || len(b.Applied) != 1 || len(facts(t, s, "")) != 4 {
		t.Fatal(d)
	}
	_, e = s.ReviewBatch(reviewAssignment(b, "revert"))
	must(t, e)
	if d = facts(t, s, "mine")[0]; d.Row.Due != "2026-12-21" || !d.History[len(d.History)-1].Reverted {
		t.Fatal(d)
	}
	b = suggest("18", moveText)
	q = editAssignment(b)
	q.Rows[0].Selected = false
	q.Rows[1].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	b = applyFollow(t, s, b)
	if len(facts(t, s, "")) != 5 || facts(t, s, "mine")[0].Row.Due != "2026-12-21" || b.Applied["fair"].ID == "" {
		t.Fatal(b)
	}
}
func TestFollowStates(t *testing.T) {
	s := testWorkspace(t)
	b := localAssignment(t, s, "a", "请我交方案给市场部，技术总监验收", []AssignmentRow{{ID: "x", Kind: "work", Title: "方案", Quote: "方案", Roles: []AssignmentRole{{Role: "owner", Name: "我"}, {Role: "reporter", Name: "市场部"}, {Role: "acceptor", Name: "技术总监"}}}})
	applyFollow(t, s, b)
	for _, k := range []string{"delivered", "executed", "completed", "reported", "accepted"} {
		d := facts(t, s, "")[0]
		b, e := s.ProposeChange(k, AssignmentChange{Target: &d.Work, Kind: k, Value: k}, k)
		must(t, e)
		applyFollow(t, s, b)
		d = facts(t, s, "")[0]
		if !slices.Contains(d.Flags, k) || k == "delivered" && (d.Status == "done" || slices.Contains(d.Flags, "executed") || len(facts(t, s, "report")) != 1) || k == "completed" && len(facts(t, s, "哪些做完但未汇报")) != 1 || k == "reported" && (slices.Contains(d.Flags, "accepted") || len(facts(t, s, "report")) != 0 || d.History[3].Change.Recipient != "市场部") {
			t.Fatal(d)
		}
	}
}

func TestFollowPermission(t *testing.T) {
	s := testWorkspace(t)
	roles := []string{"owner", "assignor", "waiting", "collaborator", "reporter", "acceptor"}
	row := AssignmentRow{ID: "test", Kind: "work", Title: "方案", Quote: "方案"}
	text := "请提交方案"
	for _, name := range roles {
		_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES (?,1,'person',?)", name, name)
		must(t, e)
		text += " " + name
		row.Roles = append(row.Roles, AssignmentRole{Role: name, Name: name})
	}
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','王工')")
	must(t, e)
	b := applyFollow(t, s, localAssignment(t, s, "roles", text, []AssignmentRow{row}))
	work := b.Applied["test"]
	m, e := s.ProposeChange("deadline", AssignmentChange{Kind: "due", Value: day, Target: &work}, "新截止")
	must(t, e)
	applyFollow(t, s, m)
	a, requests := assignmentAgent(t, s)
	catalog, e := a.AccessCatalog()
	must(t, e)
	var due, source access.Ref
	var refs []access.Ref
	for _, item := range catalog.Items {
		r := item.Ref
		refs = append(refs, r)
		if r.Kind == "work_due" {
			due = r
		}
		if r.Kind == "conversation_message" && r.ID == m.Task {
			source = r
		}
	}
	if due.ID == "" || source.ID == "" {
		t.Fatal("missing permission resources")
	}
	authorize := func(exclude bool) ReportRequest {
		c, e := a.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		for _, r := range refs {
			if exclude && r == source {
				continue
			}
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}, Override: &roles})
		}
		p, e := a.PreviewAccess(c.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(p.Token))
		c, e = a.AccessCatalog()
		must(t, e)
		return ReportRequest{Confirmed: true, Version: c.Draft.Version, Channel: c.Channel, Refs: []access.Ref{due}}
	}
	req := authorize(false)
	req.Audience = roles
	out, e := a.GenerateReport(req)
	must(t, e)
	if len(requests) != 1 || <-requests != `["2026-12-17"]` {
		t.Fatal("wrong projection")
	}
	req = authorize(true)
	for _, role := range roles {
		t.Run(role, func(t *testing.T) {
			req.Audience = []string{role}
			if _, e := a.GenerateReport(req); e == nil || len(requests) != 0 {
				t.Fatal("revoked source escaped")
			}
		})
	}
	if _, e = a.ViewReport(out.Token); e == nil {
		t.Fatal("cached report after revoke")
	}
	h, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "m", Task: "m", Sender: "user", Text: moveText}))
	r, e := a.RecordAssignment(h.SessionID, "m", "2026-12-17T01:20:00Z", "Asia/Shanghai")
	must(t, e)
	pending, e := a.SuggestAssignment(grantAssignments(t, a, []access.Ref{r}))
	must(t, e)
	<-requests
	q := editAssignment(pending)
	q.Rows[1].Selected = true
	pending, e = s.EditAssignment(q)
	must(t, e)
	grantAssignments(t, a, nil)
	if _, e = s.ReviewBatch(reviewAssignment(pending, "apply")); e != access.ErrRestricted {
		t.Fatal("revoked confirmation", e)
	}
	countWork(t, s.db, 1)
	if _, e = s.RecheckAssignment("denied", pending.ID, pending.Rev, pending.Digest); e != access.ErrRestricted {
		t.Fatal("rechecked revoked input", e)
	}
	grantAssignments(t, a, []access.Ref{r})
	fresh, e := s.RecheckAssignment("renewed", pending.ID, pending.Rev, pending.Digest)
	must(t, e)
	if fresh.Items[1].Assignment.Selected {
		t.Fatal("renewal kept stale selection")
	}
}

func TestFollowChoiceFaultAndCompensation(t *testing.T) {
	s := testWorkspace(t)
	row := AssignmentRow{ID: "x", Title: "方案", Quote: "方案", Kind: "work", Due: "周五"}
	b := localAssignment(t, s, "two", "请周五提交方案", []AssignmentRow{row, {ID: "y", Title: "方案", Quote: "方案", Kind: "work"}})
	applyFollow(t, s, b)
	proposal := func(id string) Batch {
		return localAssignment(t, s, id, "方案改为下周五", []AssignmentRow{{ID: "x", Title: "方案", Kind: "work", Quote: "方案改为下周五", Change: &AssignmentChange{Kind: "due", Value: "下周五"}}})
	}
	b = proposal("choose")
	q := editAssignment(b)
	if len(q.Rows[0].Matches) != 2 || q.Rows[0].Change.Target != nil {
		t.Fatal("ambiguous target")
	}
	q.Rows[0].Selected = true
	if _, e := s.EditAssignment(q); e == nil {
		t.Fatal("implicit choice")
	}
	q.Rows[0].Change.Target = &q.Rows[0].Matches[0].Ref
	b, e := s.EditAssignment(q)
	must(t, e)
	if b.Items[0].Assignment.Selected {
		t.Fatal("choice not reviewed")
	}
	q = editAssignment(b)
	q.Rows[0].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	_, e = s.db.Exec("CREATE TRIGGER fail_update BEFORE INSERT ON assignment_event BEGIN SELECT RAISE(ABORT,'fault'); END")
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("ignored event failure")
	}
	for _, d := range facts(t, s, "") {
		if d.Work.Revision != 1 || len(d.History) > 0 {
			t.Fatal("partial update")
		}
	}
	_, e = s.db.Exec("DROP TRIGGER fail_update")
	must(t, e)
	b = applyFollow(t, s, b)
	ref := b.Applied["x"]
	m, e := s.ProposeChange("manual", AssignmentChange{Kind: "due", Value: day, Target: &ref}, "手改")
	must(t, e)
	applyFollow(t, s, m)
	undo, e := s.ReviewBatch(reviewAssignment(b, "revert"))
	must(t, e)
	if undo.Compensation == "" || len(facts(t, s, "near")) != 1 {
		t.Fatal("manual edit lost")
	}
	restore, e := s.ShowBatch(undo.Compensation)
	must(t, e)
	restore, e = s.Stage("proposal submit", StageRequest{ID: restore.ID, Task: restore.Task, Rev: restore.Rev, Operation: "submit"})
	must(t, e)
	applyFollow(t, s, restore)
	if len(facts(t, s, "near")) != 0 {
		t.Fatal("not restored")
	}
	b = proposal("reject")
	_, e = s.ReviewBatch(reviewAssignment(b, "reject"))
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("rejected")
	}
	b = proposal("distinct")
	q = editAssignment(b)
	q.Rows[0].Distinct = true
	q.Rows[0].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	applyFollow(t, s, b)
	countWork(t, s.db, 3)
}

func TestFollowFilters(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES ('me',1,'person','我'),('peer',1,'person','王工');
 INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES('promise',1,'me','peer','方案','','agreed')`)
	must(t, e)
	b := localAssignment(t, s, "a", "请我周五提交方案，CTO 交办，向市场部汇报", []AssignmentRow{{ID: "x", Kind: "work", Title: "方案", Quote: "周五提交方案", Due: "周五", Roles: []AssignmentRole{{Role: "owner", Name: "我"}, {Role: "reporter", Name: "市场部"}, {Role: "assignor", Name: "CTO"}}}})
	ref := applyFollow(t, s, b).Applied["x"]
	if len(facts(t, s, "promises")) != 0 {
		t.Fatal("role is not a promise")
	}
	_, e = s.LinkObjects(LinkDraft{ref, Ref{"commitment", "promise", 1}, "related"})
	must(t, e)
	for i, c := range []AssignmentChange{{Kind: "decision", Value: "请确认"}, {Kind: "wait", Recipient: "王工", Value: "资料"}, {Kind: "wait", Recipient: "王工", Value: "参数"}, {Kind: "reply", WaitIndex: 1, Value: "收到参数"}} {
		c.Target = &ref
		b, e = s.ProposeChange(c.Value, c, c.Value)
		must(t, e)
		ref = applyFollow(t, s, b).Applied["change"]
		if i == 3 && facts(t, s, "")[0].Row.Waits[0].Status != "waiting" {
			t.Fatal("unrelated wait closed")
		}
	}
	for k, q := range map[string]string{"mine": "我的事项", "assigned": "CTO 交办了什么", "waiting": "哪些事项等王工回复", "promises": "我的承诺", "decision": "待决策", "report": "待汇报", "near": "临近截止"} {
		a, b := facts(t, s, k), facts(t, s, q)
		if len(a) != 1 || len(b) != 1 || a[0].Work != ref || b[0].Work != ref || a[0].Source.Body == "" || len(b[0].History) != 4 {
			t.Errorf("missing facts %s", k)
		}
	}
}

func TestFollowDependenciesAndEvidence(t *testing.T) {
	s := testWorkspace(t)
	b := localAssignment(t, s, "deps", "请我提交方案，先调研，技术总监验收", []AssignmentRow{{ID: "a", Title: "调研", Kind: "work", Quote: "调研"}, {ID: "b", Title: "方案", Kind: "work", Quote: "方案", BlockedBy: []string{"a"}, Roles: []AssignmentRole{{Role: "acceptor", Name: "技术总监"}}}})
	b = applyFollow(t, s, b)
	ref := b.Applied["b"]
	pending, e := s.ProposeChange("pending", AssignmentChange{Kind: "due", Target: &ref, Value: day}, "手改")
	must(t, e)
	parent := b.Applied["a"]
	update, e := s.ProposeChange("parent", AssignmentChange{Kind: "progress", Target: &parent, Value: "调研中"}, "调研中")
	must(t, e)
	applyFollow(t, s, update)
	if _, e = s.ReviewBatch(reviewAssignment(pending, "apply")); e == nil {
		t.Fatal("dependency changed")
	}
	pending, e = s.RecheckAssignment("recheck", pending.ID, pending.Rev, pending.Digest)
	must(t, e)
	if pending.Items[0].Assignment.Selected || pending.Items[0].Assignment.Change.Dependencies[0].Revision != 2 {
		t.Fatal("stale dependency")
	}
	update, e = s.ProposeChange("delivery", AssignmentChange{Kind: "delivered", Target: &ref, Value: "已交付"}, "已交付")
	must(t, e)
	if update.Items[0].Assignment.Change.Before == "" {
		t.Error("missing prior state")
	}
	ref = applyFollow(t, s, update).Applied["change"]
	if _, e = s.ProposeChange("duplicate", AssignmentChange{Kind: "delivered", Target: &ref, Value: "已交付"}, "已交付"); e == nil {
		t.Error("duplicate event")
	}
	if _, e = s.ProposeChange("accept", AssignmentChange{Kind: "accepted", Target: &ref, Value: "已交付"}, "已交付"); e == nil {
		t.Error("reused delivery evidence")
	}
}

func TestFollowOwner(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('a',1,'person','王工'),('b',1,'person','王工')")
	must(t, e)
	b := localAssignment(t, s, "mine", "请我交方案", []AssignmentRow{{ID: "x", Title: "方案", Quote: "方案", Kind: "work", Roles: []AssignmentRole{{Role: "owner", Name: "我"}}}})
	ref := applyFollow(t, s, b).Applied["x"]
	b, e = s.ProposeChange("owner", AssignmentChange{Kind: "owner", Target: &ref, Value: "王工"}, "王工负责")
	must(t, e)
	q := editAssignment(b)
	if q.Rows[0].Selected || len(q.Rows[0].Roles[0].Candidates) != 2 {
		t.Fatal("ambiguous owner")
	}
	q.Rows[0].Roles[0].Entity = &q.Rows[0].Roles[0].Candidates[1]
	q.Rows[0].Selected = true
	b, e = s.EditAssignment(q)
	must(t, e)
	b = applyFollow(t, s, b)
	if len(facts(t, s, "mine")) != 0 || facts(t, s, "")[0].Row.Roles[0].Entity.ID != "b" {
		t.Fatal("wrong owner")
	}
	_, e = s.ReviewBatch(reviewAssignment(b, "revert"))
	must(t, e)
	if len(facts(t, s, "mine")) != 1 {
		t.Fatal("owner lost")
	}
}

func TestFollowUnknownPolicy(t *testing.T) {
	s := testWorkspace(t)
	b := localAssignment(t, s, "scope", "请提交方案", []AssignmentRow{{ID: "x", Title: "方案", Kind: "work", Quote: "方案"}})
	ref := applyFollow(t, s, b).Applied["x"]
	p, e := s.ProposeChange("progress", AssignmentChange{Kind: "progress", Value: "进展", Target: &ref}, "进展")
	must(t, e)
	_, e = s.db.Exec("DELETE FROM access_epoch")
	must(t, e)
	if items, e := s.QueryAssignments("", day); e == nil || len(items) > 0 {
		t.Error("unknown policy read")
	}
	if _, e = s.ReviewBatch(reviewAssignment(p, "apply")); e == nil {
		t.Error("unknown policy write")
	}
}

func TestFollowWaitSelection(t *testing.T) {
	for _, kind := range []string{"reply", "partial"} {
		for _, scenario := range []string{"choose", "firstClosed", "recheck", "ambiguous", "explicit"} {
			t.Run(kind+"/"+scenario, func(t *testing.T) {
				s := testWorkspace(t)
				wait := func(name, body string) AssignmentWait {
					return AssignmentWait{Person: AssignmentRole{Name: name}, Body: body, Quote: name + body}
				}
				li, wang := wait("李工", "图纸"), wait("王工", "参数")
				waits := []AssignmentWait{li, wang}
				if scenario == "ambiguous" {
					waits = append(waits, wait("王工", "样品"))
				}
				setup := localAssignment(t, s, "setup", "请交方案，等李工图纸、王工参数、王工样品", []AssignmentRow{
					{ID: "a", Kind: "work", Title: "方案", Quote: "方案", Waits: waits},
					{ID: "b", Kind: "work", Title: "方案", Quote: "方案", Waits: []AssignmentWait{wang}},
				})
				refs := applyFollow(t, s, setup).Applied
				closeFirst := func(ref Ref) Ref {
					m, e := s.ProposeChange("close", AssignmentChange{Kind: "reply", Target: &ref, WaitIndex: 0, Value: "已到"}, "已到")
					must(t, e)
					return applyFollow(t, s, m).Applied["change"]
				}
				if scenario == "firstClosed" {
					refs["a"] = closeFirst(refs["a"])
				}
				msg, value := "王工参数已到", "已到"
				if kind == "partial" {
					msg, value = "王工参数部分已到，还缺尺寸", "尺寸"
				}
				if scenario == "ambiguous" {
					msg = "王工回复：" + value
				}
				b := localAssignment(t, s, "feedback", msg, []AssignmentRow{{ID: "r", Kind: "work", Title: "方案", Quote: msg, Change: &AssignmentChange{Kind: kind, Value: value, Recipient: "王工"}}})
				q := editAssignment(b)
				if len(q.Rows[0].Matches) != 2 || q.Rows[0].Change.Target != nil {
					t.Fatal("expected two candidates")
				}
				target := refs["a"]
				if scenario == "recheck" {
					target = refs["b"]
				}
				q.Rows[0].Change.Target = &target
				q.Rows[0].Change.WaitIndex = 0 // Default sent by AssignmentCard.choose.
				b, e := s.EditAssignment(q)
				must(t, e)
				selectRow := func(b Batch) Batch {
					q := editAssignment(b)
					q.Rows[0].Selected = true
					next, e := s.EditAssignment(q)
					must(t, e)
					return next
				}
				if scenario == "recheck" {
					b = selectRow(b)
					closeFirst(target)
					if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
						t.Fatal("stale approval")
					}
					b, e = s.RecheckAssignment("refresh", b.ID, b.Rev, b.Digest)
					must(t, e)
				}
				if scenario == "ambiguous" {
					q = editAssignment(b)
					c := q.Rows[0].Change
					if c.WaitIndex != -1 || c.Recipient != "" || c.Before != "" {
						t.Fatalf("implicit choice %+v", c)
					}
					q.Rows[0].Selected = true
					if _, e = s.EditAssignment(q); e == nil {
						t.Fatal("ambiguous wait accepted")
					}
					q.Rows[0].Selected = false
					c.WaitIndex = 1
					b, e = s.EditAssignment(q)
					must(t, e)
				}
				row := b.Items[0].Assignment
				c := row.Change
				if row.Selected || c.Target == nil || *c.Target != refs["a"] || c.WaitIndex != 1 || c.Recipient != "王工" || !strings.Contains(c.Before, "王工 · 参数") {
					t.Fatalf("wrong preview %+v", c)
				}
				index := 1
				if scenario == "explicit" {
					index = 0
					q = editAssignment(b)
					q.Rows[0].Change.WaitIndex = index
					b, e = s.EditAssignment(q)
					must(t, e)
					if b.Items[0].Assignment.Change.Recipient != "李工" {
						t.Fatal("explicit edit lost")
					}
				}
				applyFollow(t, s, selectRow(b))
				for _, d := range facts(t, s, "") {
					if d.Work.ID != refs["a"].ID {
						continue
					}
					got := d.Row.Waits
					want := "replied"
					if kind == "partial" {
						want = "partial"
						if len(got) != len(waits)+1 || got[len(waits)].Person.Name != waits[index].Person.Name || got[len(waits)].Body != value {
							t.Fatal(got)
						}
					} else if len(got) != len(waits) {
						t.Fatal(got)
					}
					for i := range waits {
						status := "waiting"
						if i == index {
							status = want
						} else if i == 0 && scenario == "firstClosed" {
							status = "replied"
						}
						if got[i].Status != status {
							t.Fatalf("wait %d got %s want %s", i, got[i].Status, status)
						}
					}
					return
				}
				t.Fatal("missing target")
			})
		}
	}
}

func TestFollowManualWaitIdentity(t *testing.T) {
	for _, kind := range []string{"reply", "partial"} {
		for _, scenario := range []string{"replace", "samePerson", "identical", "removed", "closed", "unknown", "append", "initial", "partialOrigin"} {
			t.Run(kind+"/"+scenario, func(t *testing.T) {
				s := testWorkspace(t)
				row := AssignmentRow{ID: "a", Kind: "work", Title: "方案", Quote: "方案"}
				if scenario == "initial" || scenario == "partialOrigin" {
					row.Waits = []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "参数", Quote: "王工参数"}}
				}
				setup := localAssignment(t, s, "setup", "请交方案，等王工参数", []AssignmentRow{row})
				ref := applyFollow(t, s, setup).Applied["a"]
				change := func(op, k, person, body string) Batch {
					p, e := s.ProposeChange(op, AssignmentChange{Kind: k, Target: &ref, Recipient: person, Value: body}, person+body)
					must(t, e)
					b := applyFollow(t, s, p)
					ref = b.Applied["change"]
					return b
				}
				index := 0
				var original Batch
				if scenario == "partialOrigin" {
					original = change("original", "partial", "", "参数")
					index = 1
				} else if scenario != "initial" {
					original = change("original", "wait", "王工", "参数")
				}
				value, evidence := "参数已到", "王工参数已到"
				if kind == "partial" {
					value, evidence = "尺寸", "王工参数部分已到，还缺尺寸"
				}
				p, e := s.ProposeChange("pending", AssignmentChange{Kind: kind, Target: &ref, WaitIndex: index, Value: value}, evidence)
				must(t, e)
				switch scenario {
				case "initial", "append":
					change("unrelated", "wait", "李工", "图纸")
				case "closed":
					change("close", "reply", "", "参数已到")
				case "unknown":
					change("unrelated", "wait", "李工", "图纸")
					_, e = s.db.Exec("DELETE FROM object_version WHERE kind='work_item' AND object=? AND rev=?", ref.ID, original.Applied["change"].Revision)
					must(t, e)
				default:
					undone, e := s.ReviewBatch(reviewAssignment(original, "revert"))
					must(t, e)
					current := facts(t, s, "")[0]
					if undone.State != "reverted" || len(current.Row.Waits) != index {
						t.Fatal("undo did not remove original")
					}
					ref = current.Work
					switch scenario {
					case "replace":
						change("replacement", "wait", "李工", "图纸")
					case "samePerson":
						change("replacement", "wait", "王工", "图纸")
					case "identical", "partialOrigin":
						change("replacement", "wait", "王工", "参数")
					}
				}
				before := facts(t, s, "")[0]
				if _, e = s.ReviewBatch(reviewAssignment(p, "apply")); e != ErrConflict {
					t.Fatalf("stale apply: %v", e)
				}
				refreshed, e := s.RecheckAssignment("refresh", p.ID, p.Rev, p.Digest)
				if scenario != "initial" && scenario != "append" {
					if e != ErrConflict {
						t.Errorf("unsafe refresh: %v", e)
					}
					old, err := s.ShowBatch(p.ID)
					must(t, err)
					if old.State != "pending" || old.Digest != p.Digest || old.Rev != p.Rev {
						t.Fatal("lost pending review")
					}
					// Even an edit supplying the latest work revision cannot bypass recheck.
					q := editAssignment(old)
					q.Rows[0].Change.Target = &before.Work
					if _, err = s.EditAssignment(q); err != ErrConflict {
						t.Fatal("stale edit rebound")
					}
					rejected, err := s.ReviewBatch(reviewAssignment(old, "reject"))
					must(t, err)
					if rejected.State != "rejected" || !reflect.DeepEqual(before, facts(t, s, "")[0]) {
						t.Fatal("work, waits or history changed")
					}
					return
				}
				must(t, e)
				q := editAssignment(refreshed)
				if q.Rows[0].Selected || !sameTarget(q.Rows[0].Change.Target, &ref) || q.Rows[0].Change.Recipient != "王工" {
					t.Fatal("incorrect review")
				}
				q.Rows[0].Selected = true
				accepted, e := s.EditAssignment(q)
				must(t, e)
				applyFollow(t, s, accepted)
				d := facts(t, s, "")[0]
				w := d.Row.Waits
				if d.Work.Revision != ref.Revision+1 || len(w) < 2 || w[1].Person.Name != "李工" || w[1].Status != "waiting" {
					t.Fatal(d)
				}
				if kind == "reply" && (len(w) != 2 || w[0].Status != "replied") || kind == "partial" && (len(w) != 3 || w[0].Status != "partial" || w[2].Person.Name != "王工" || w[2].Body != "尺寸") {
					t.Fatal(w)
				}
			})
		}
	}
}
