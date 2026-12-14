package workspace

import (
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

// Replay from a new SQLite file per case. Stable seed IDs distinguish namesakes;
// carry generated IDs from receipts, never select the first matching name.
func firstDay(t *testing.T) (*Service, string) {
	path := filepath.Join(t.TempDir(), store.Filename)
	db, e := store.Open(t.Context(), path)
	must(t, e)
	t.Cleanup(func() { must(t, db.Close()) })
	s := New(t.Context(), db)
	_, e = db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES
 ('self',1,'person','本人'),('other',1,'person','林某'),('peer',1,'person','林某'),
 ('client',1,'person','乙客户'),('p',1,'person','CTO'),('q',1,'person','研发代表'),
 ('alpha',1,'project','甲项目'),('beta',1,'project','甲项目'),('org',1,'organization','甲公司')`)
	must(t, e)
	me, e := s.ResolveEntity("self")
	must(t, e)
	me.Affiliations = []Affiliation{{OrganizationID: "org", Title: "技术管培生", IsCurrent: true, ValidFrom: "2026-12-14T01:00:00Z"}}
	_, e = s.SaveEntity(me.EntityDraft)
	must(t, e)
	_, e = s.SaveExchange(ExchangeDraft{Title: "面试", Body: "CTO 与林某面试", Participants: []string{"p", "other"}, OccurredAt: "2026-12-13T01:00:00Z"})
	must(t, e)
	_, e = s.SaveExchange(ExchangeDraft{Title: "旧纪要", Body: "上次报价", Participants: []string{"client"}, OccurredAt: "2026-12-14T01:00:00Z"})
	must(t, e)
	return s, path
}

func reopenScenario(t *testing.T, s *Service, path string) *Service {
	must(t, s.db.Close())
	db, e := store.Open(t.Context(), path)
	must(t, e)
	t.Cleanup(func() { must(t, db.Close()) })
	return New(t.Context(), db)
}

// DEA-766 §19.1/02: a tentative trial is not a reciprocal promise.
func TestVisit(t *testing.T) {
	s, _ := firstDay(t)
	const goal = "本人今天走访乙客户，本人承诺周五给乙客户寄样，乙客户还在考虑试用。"
	b := captureBatch(t, s, goal, `{"item":{"promises":{"promise":{"from":"本人","to":"乙客户"}},"items":[
 {"id":"a","kind":"entity","title":"本人","profile":{"kind":"person"}},
 {"id":"b","kind":"entity","title":"乙客户","profile":{"kind":"person"}},
 {"id":"visit","kind":"exchange","title":"走访乙客户","participants":["@a","@b"],"occurredAt":"2026-12-15T01:00:00Z"},
 {"id":"promise","kind":"commitment","title":"寄样","body":"周五给乙客户寄样","promisorId":"@a","promiseeId":"@b","dueAt":"2026-12-18T01:00:00Z"}]}}`)
	check := func(n int) {
		visits, e := s.ListExchanges("client")
		must(t, e)
		if len(visits) != n+1 || !slices.ContainsFunc(visits, func(v ExchangeDraft) bool { return v.Body == "上次报价" }) {
			t.Fatal(visits)
		}
		out, e := s.ListCommitments(CommitmentQuery{PersonID: "self"})
		must(t, e)
		if len(out) != n {
			t.Fatal(out)
		}
	}
	check(0)
	applied := reviewCapture(t, s, b, "apply")
	check(1)
	c, e := s.GetCommitment(applied.Applied["promise"].ID)
	must(t, e)
	ev, e := s.GetEvidence(c.EvidenceID)
	must(t, e)
	if ev.Quote != goal || c.PromisorID != "self" || c.PromiseeID != "client" || c.ExchangeID != applied.Applied["visit"].ID || c.DueAt != "2026-12-18T01:00:00.000000000Z" {
		t.Fatal(c, ev)
	}
}

const delegation = "CTO 让我周五前提交甲项目方案，等测试部周三给数据，等采购部报价。"

func delegate(t *testing.T, s *Service, id string) Batch {
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: id, Task: id, Sender: "user", Text: delegation}))
	source, e := a.RecordAssignment(h.SessionID, id, "2026-12-15T01:00:00Z", "Asia/Shanghai")
	must(t, e)
	b, e := s.stageAssignment(source.ID, []AssignmentRow{{ID: "plan", Kind: "work", Title: "提交甲项目方案", Quote: "周五前提交甲项目方案", Due: "周五",
		Roles: []AssignmentRole{{Role: "assignor", Name: "CTO"}, {Role: "owner", Name: "我"}},
		Waits: []AssignmentWait{{Person: AssignmentRole{Name: "测试部"}, Body: "数据", Expected: "周三", Quote: "测试部周三给数据"}, {Person: AssignmentRole{Name: "采购部"}, Body: "报价", Quote: "采购部报价"}}}})
	must(t, e)
	return b
}

func TestDelegation(t *testing.T) {
	s, path := firstDay(t)
	// AssignmentRow has no project field. Check ambiguity in Chat, then
	// use the explicit link operation only after the user selects a project.
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "synthetic"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	for _, id := range []string{"alpha", "beta"} {
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: "entity", ID: id, Revision: 1}, AI: "models", Models: []string{c.Channel}})
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	q := ChatRequest{Scope: "private", Question: delegation, Task: "which", Channel: c.Channel, Version: c.Draft.Version, SessionID: h.SessionID, Model: cfg.Model, BaseURL: cfg.BaseURL}
	lookupFixture(t, s, &q, modelLookup{Scope: "project", Query: "甲项目", Kinds: []string{"work", "waits"}})
	p, e := a.PlanChat(q)
	must(t, e)
	if !p.Incomplete || len(p.Request.Sources) != 0 || len(p.Context) != 0 {
		t.Fatal("guessed project", p)
	}
	q.Sources = []access.Ref{{Kind: "field", ID: "alpha", Part: "name", Revision: 1}}
	p, e = a.PlanChat(q)
	must(t, e)
	if !slices.Equal(p.Request.Sources, q.Sources) || !slices.Equal(p.Parts, []string{"甲项目"}) {
		t.Fatal(p)
	}
	b := delegate(t, s, "work")
	countWork(t, s.db, 0)
	r := b.Items[0].Assignment
	if r.Due != "2026-12-18" || r.Waits[0].Expected != "2026-12-16" || r.Roles[0].Name != "CTO" || r.Roles[1].Name != "我" || r.Waits[0].Promise != nil {
		t.Fatal(r)
	}
	op := reviewAssignment(b, "apply")
	_, e = s.ReviewBatch(op)
	must(t, e) // simulate losing the successful reply
	s = reopenScenario(t, s, path)
	got, e := s.ShowBatch(b.ID)
	must(t, e)
	if got.State != "applied" || got.Applied["plan"].ID == "" {
		t.Fatal(got)
	}
	replay, e := s.ReviewBatch(op)
	must(t, e)
	if !reflect.DeepEqual(got.Applied, replay.Applied) || got.Rev != replay.Rev {
		t.Fatal("receipt drift")
	}
	link, e := s.LinkObjects(LinkDraft{Source: Ref{Kind: "entity", ID: q.Sources[0].ID, Revision: 1}, Target: got.Applied["plan"], Role: "related"})
	must(t, e)
	links, e := s.ListLinks("entity", "alpha")
	must(t, e)
	other, e := s.ListLinks("entity", "beta")
	must(t, e)
	if !slices.Equal(links, []ObjectLink{link}) || len(other) != 0 {
		t.Fatal("project link drift", links, other)
	}
	repeat := delegate(t, s, "repeat")
	matches := repeat.Items[0].Assignment.Matches
	if len(matches) != 1 || matches[0].Ref.ID != got.Applied["plan"].ID {
		t.Fatal(matches)
	}
	if _, e = s.ReviewBatch(reviewAssignment(repeat, "apply")); e == nil {
		t.Fatal("silent duplicate")
	}
	countWork(t, s.db, 1)
}

func TestDepartmentProgress(t *testing.T) {
	s, path := firstDay(t)
	ref := applyFollow(t, s, delegate(t, s, "work")).Applied["plan"]
	s = reopenScenario(t, s, path)
	b, e := s.ProposeChange("progress", AssignmentChange{Kind: "partial", Target: &ref, WaitIndex: 0, Value: "第二批数据"}, "测试部只回了第一批，还缺第二批数据，采购部还没回。")
	must(t, e)
	before := facts(t, s, "")
	if len(before) != 1 || before[0].Row.Waits[0].Status != "waiting" {
		t.Fatal(before)
	}
	applyFollow(t, s, b)
	after := facts(t, s, "")
	if len(after) != 1 || after[0].Work.ID != ref.ID || len(after[0].History) != len(before[0].History)+1 {
		t.Fatal(after)
	}
	w := after[0].Row.Waits
	if len(w) != 3 || w[0].Status != "partial" || w[1].Status != "waiting" || w[1].Person.Name != "采购部" || w[2].Status != "waiting" || w[2].Body != "第二批数据" {
		t.Fatal(w)
	}
	countWork(t, s.db, 1)
}

// DEA-763: the same person keeps the job across correction, undo and reopen.
func TestIdentityRestart(t *testing.T) {
	s, path := firstDay(t)
	check := func(name string) {
		me, e := s.ResolveEntity("self")
		must(t, e)
		if len(me.Affiliations) != 1 || me.Affiliations[0].Title != "技术管培生" || len(me.Aliases) != 1 || me.Aliases[0].Text != name {
			t.Fatal(me)
		}
		for _, id := range []string{"other", "peer"} {
			p, e := s.ResolveEntity(id)
			must(t, e)
			if p.Name != "林某" || p.Ref.Revision != 1 || len(p.Aliases) != 0 {
				t.Fatal(p)
			}
		}
	}
	d := identityDeskFor(t, s, "self", false)
	d.chatClock = func() time.Time { return time.Date(2026, 12, 16, 12, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	stage := func(task, goal, action, name string) Batch {
		ans := d.identity(d.plan(task, goal), action, name)
		if ans.Batch == nil || ans.Batch.Items[0].Target != "self" {
			t.Fatal(ans)
		}
		return *ans.Batch
	}
	reviewCapture(t, s, stage("name", "我叫林甲", "introduce", "林甲"), "apply")
	fix := stage("fix", "我的姓名更正为林乙", "correct", "林乙")
	check("林甲")
	applied := reviewCapture(t, s, fix, "apply")
	check("林乙")
	reviewCapture(t, s, applied, "revert")
	s = reopenScenario(t, s, path)
	check("林甲")
}
