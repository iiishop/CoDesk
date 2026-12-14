package workspace

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestInsightDefault(t *testing.T) {
	s := testWorkspace(t)
	var ok bool
	must(t, s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='insight_rule')").Scan(&ok))
	if !ok {
		t.Fatal("missing durable opt-in")
	}
	must(t, s.db.QueryRow("SELECT enabled FROM insight_rule").Scan(&ok))
	if ok {
		t.Fatal("background model enabled by default")
	}
}

type insightFixture struct {
	open           func() *Service
	start          func(*Service) *Agent
	visit          func(*Service, string, string) ExchangeDraft
	wire, replies  chan string
	beforeResponse chan func()
	url            string
}

func newInsightFixture(t *testing.T) insightFixture {
	root := t.TempDir()
	open := func() *Service {
		db, e := store.Open(t.Context(), filepath.Join(root, store.Filename))
		must(t, e)
		t.Cleanup(func() { must(t, db.Close()) })
		return New(t.Context(), db)
	}
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), "node", script, filepath.Join(root, "pi"))
	must(t, e)
	t.Cleanup(bridge.Close)
	start := func(s *Service) *Agent {
		a, e := NewAgent(s, root, func() *pi.Bridge { return bridge })
		must(t, e)
		return a
	}
	wire := make(chan string, 10)
	replies := make(chan string, 10)
	beforeResponse := make(chan func(), 1)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Messages []struct{ Content string }
			Model    string
			Stream   bool
			Tools    json.RawMessage
			Limit    int `json:"max_tokens"`
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || q.Model != "fixture" || !q.Stream || len(q.Messages) != 2 || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic" || len(q.Tools) > 0 || q.Limit != 500 {
			t.Error("unexpected background request", q)
			w.WriteHeader(400)
			return
		}
		wire <- q.Messages[1].Content
		select {
		case hook := <-beforeResponse:
			hook()
		default:
		}
		select {
		case answer := <-replies:
			raw, _ := json.Marshal(answer)
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":%s},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", raw)
		default:
			t.Error("unexpected retry")
			w.WriteHeader(500)
		}
	}))
	t.Cleanup(api.Close)
	visit := func(s *Service, personID, body string) ExchangeDraft {
		x, e := s.SaveExchange(ExchangeDraft{Title: "隐去标题", Body: body, Participants: []string{personID}})
		must(t, e)
		return x
	}
	return insightFixture{open, start, visit, wire, replies, beforeResponse, api.URL}
}

func TestInsightLoopback(t *testing.T) {
	f := newInsightFixture(t)
	s := f.open()
	a := f.start(s)
	wire, replies, beforeResponse := f.wire, f.replies, f.beforeResponse
	_, e := a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: f.url + "/v1", Model: "fixture", APIKey: "synthetic"})
	must(t, e)
	person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "隐去姓名"})
	must(t, e)
	visit := func(body string) ExchangeDraft { return f.visit(s, person.Ref.ID, body) }
	old := visit("甲公司希望断网可填单")
	visit("不准使用的断网记录")
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.Local)
	a.chatClock = func() time.Time { return now }
	scan := func() { must(t, scanInsights(a, now)) }
	scan()
	rule, e := a.GetInsightRule()
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	rule.Enabled = true
	rule.Channel = cat.Channel
	rule, e = a.SaveInsightRule(rule)
	must(t, e)
	fresh := visit("乙客户提出离线录入")
	scan()
	if len(wire) != 0 {
		t.Fatal("unauthorized dispatch")
	}
	grant := func(visits ...ExchangeDraft) { grantVisits(t, a, visits...) }
	grant(old, fresh)
	now = now.Add(11 * time.Hour)
	scan()
	if len(wire) != 0 {
		t.Fatal("quiet dispatch")
	}
	now = now.Add(10 * time.Hour)
	replies <- `{"lookup":{"kind":"exchange","query":"断网"}}`
	replies <- `{"kind":"opportunity","reason":"两家都需要无网络录入","next":"核对离线同步场景","evidence":[{"index":1,"quote":"离线录入"},{"index":2,"quote":"断网可填单"}]}`
	scan()
	if len(wire) != 2 {
		t.Fatal("missing lookup", len(wire))
	}
	first, last := <-wire, <-wire
	t.Log(first, last)
	if !strings.Contains(first, "离线录入") || strings.Contains(first, "断网") || !strings.Contains(last, "断网可填单") || strings.Contains(first+last, "不准") || strings.Contains(first+last, "隐去") {
		t.Fatal("wrong scope")
	}
	must(t, s.db.Close())
	s = f.open()
	a = f.start(s)
	a.chatClock = func() time.Time { return now }
	scan()
	board, e := a.InsightBoard()
	must(t, e)
	if len(board) != 1 || len(board[0].Sources) != 2 || board[0].Sources[1].ID != old.Ref.ID || len(wire) != 0 {
		t.Fatal(board)
	}
	original, e := a.OpenInsightSource(board[0].ID, 1)
	must(t, e)
	if original != old.Body {
		t.Fatal(original)
	}
	grant(fresh)
	board2, e := a.InsightBoard()
	must(t, e)
	if len(board2) != 0 {
		t.Fatal("revoked suggestion visible")
	}
	if _, e = a.OpenInsightSource(board[0].ID, 0); e == nil {
		t.Fatal("stale source")
	}
	assertWithdrawn := func() {
		var count int
		must(t, s.db.QueryRow("SELECT count(*) FROM insight_run WHERE state='visible' OR suggestion<>''").Scan(&count))
		if count != 0 {
			t.Error("stale plaintext retained", count)
		}
	}
	assertWithdrawn()
	rule.Frequency = "hourly"
	rule, e = a.SaveInsightRule(rule)
	must(t, e)
	snapshot := func() string {
		var data string
		must(t, s.db.QueryRow(`SELECT json_array((SELECT count(*) FROM work_item),(SELECT count(*) FROM commitment),(SELECT count(*) FROM entity),(SELECT count(*) FROM exchange),(SELECT sum(revision) FROM exchange),(SELECT max(version) FROM access_policy),(SELECT count(*) FROM agent_proposal))`).Scan(&data))
		return data
	}
	for _, tc := range []struct{ body, answer, kind string }{
		{"法务说排期，活动方说座位排期，含义无关", `{"kind":"none"}`, ""},
		{"技术部向财务部索要预算，逾期未回复", `{"kind":"waiting","reason":"预算仍未回","next":"核对回复","evidence":[{"index":1,"quote":"逾期未回复"}]}`, "waiting"},
		{"答应周五给合同，清单漏记", `{"kind":"omission","reason":"承诺漏记","next":"核对清单","evidence":[{"index":1,"quote":"答应周五给合同"}]}`, "omission"},
		{"同名客户，身份待核实", `{"kind":"none"}`, ""},
		{"项目场地审批受阻", `{"kind":"risk","reason":"场地未批","next":"核对审批","evidence":[{"index":1,"quote":"审批受阻"}]}`, "risk"},
	} {
		x := visit(tc.body)
		grant(x)
		before := snapshot()
		scan()
		if len(wire) != 0 {
			t.Fatal("cooldown bypassed")
		}
		now = now.Add(time.Hour)
		replies <- tc.answer
		scan()
		if len(wire) != 1 || !strings.Contains(<-wire, tc.body) || snapshot() != before {
			t.Fatal("unexpected dispatch or business write", tc)
		}
		v, e := a.InsightBoard()
		must(t, e)
		t.Log(tc.body, tc.kind, before)
		if tc.kind == "" && len(v) != 0 || tc.kind != "" && (len(v) != 1 || v[0].Kind != tc.kind) {
			t.Fatal(v)
		}
		if tc.kind != "" {
			x.Body = "已交付，风险解除"
			_, e = s.SaveExchange(x)
			must(t, e)
			v, e = a.InsightBoard()
			must(t, e)
			if len(v) != 0 {
				t.Fatal("retired version visible")
			}
			assertWithdrawn()
		}
	}
	x := visit("只提交一次")
	grant(x)
	now = now.Add(time.Hour)
	replies <- `{"kind":"risk","reason":"虚构","next":"核对","evidence":[{"index":1,"quote":"不存在"}]}`
	if scanInsights(a, now) == nil || len(wire) != 1 {
		t.Fatal("unsupported citation")
	}
	<-wire
	now = now.Add(time.Hour)
	scan()
	if len(wire) != 0 {
		t.Fatal("failed attempt retried")
	}
	// Real reviewed assignment and subsequent revisions, with explicit
	// model permission for every underlying message and the work root.
	ref := applyFollow(t, s, localAssignment(t, s, "plan", "请周五提交方案", []AssignmentRow{{ID: "w", Kind: "work", Title: "方案", Quote: "周五提交方案", Due: "周五"}})).Applied["w"]
	for _, change := range []AssignmentChange{{Kind: "due", Value: "2026-12-24"}, {Kind: "completed", Value: "已交付"}} {
		c, e := a.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		for _, item := range c.Items {
			if item.Ref.Kind == "conversation_message" || item.Ref.Kind == "work_item" {
				c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: item.Ref, AI: "models", Models: []string{c.Channel}})
			}
		}
		pv, e := a.PreviewAccess(c.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(pv.Token))
		replies <- `{"kind":"risk","reason":"方案交付待核对","next":"核对时间","evidence":[{"index":1,"quote":"方案"}]}`
		scan()
		v, e := a.InsightBoard()
		must(t, e)
		if len(v) != 1 || v[0].Sources[0].ID != ref.ID || len(wire) != 1 {
			t.Fatal("assignment", v)
		}
		t.Log(change.Kind, <-wire)
		change.Target = &ref
		batch, e := s.ProposeChange(change.Kind, change, change.Value)
		must(t, e)
		ref = applyFollow(t, s, batch).Applied["change"]
		assertWithdrawn()
		now = now.Add(time.Hour)
	}
	scan()
	if len(wire) != 0 {
		t.Fatal("completed work dispatched")
	}
	x = visit("在途撤权")
	grant(x)
	beforeResponse <- func() {
		c, e := a.AccessCatalog()
		if e != nil {
			t.Error(e)
			return
		}
		c.Draft.Bindings = nil
		pv, e := a.PreviewAccess(c.Draft)
		if e != nil || a.ConfirmAccess(pv.Token) != nil {
			t.Error("revoke failed")
		}
	}
	replies <- `{"lookup":{"kind":"exchange","query":""}}`
	if scanInsights(a, now) == nil || len(wire) != 1 {
		t.Fatal("revocation failed to stop lookup")
	}
	<-wire
	assertWithdrawn()
	now = now.Add(time.Hour)
	var burst []ExchangeDraft
	for i := 0; i < 9; i++ {
		burst = append(burst, visit(fmt.Sprintf("合成走访%d", i)))
	}
	grant(burst...)
	replies <- `{"kind":"none"}`
	scan()
	var pending int
	must(t, s.db.QueryRow("SELECT count(*) FROM insight_event WHERE pending AND kind='exchange' AND revision=1").Scan(&pending))
	if pending != 1 {
		t.Errorf("unreviewed events must remain pending, got %d", pending)
	}
	if len(wire) != 1 {
		t.Fatal("burst dispatch count", len(wire))
	}
	<-wire
	rule.Enabled = false
	_, e = a.SaveInsightRule(rule)
	must(t, e)
	if _, e = a.SaveInsightRule(rule); e == nil {
		t.Fatal("stale rule")
	}

	now = now.Add(time.Hour)
	scan()
	if len(wire) != 0 {
		t.Fatal("disabled still dispatches")
	}
	rule, e = a.GetInsightRule()
	must(t, e)
	rule.Enabled = true
	rule.Channel = cat.Channel
	_, e = a.SaveInsightRule(rule)
	must(t, e)
	scan()
	if len(wire) != 0 {
		t.Fatal("reenabled replayed stale backlog")
	}
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: f.url + "/v1", Model: "changed", APIKey: "synthetic"})
	must(t, e)
	rule, e = a.GetInsightRule()
	must(t, e)
	if rule.Enabled || rule.Channel != "" {
		t.Error("channel rotation retained opt-in")
	}
	var receipts int
	must(t, s.db.QueryRow("SELECT count(*) FROM insight_run WHERE channel=? AND length(policy)>0 AND length(stamp)>0 AND rule_version>1 AND json_array_length(refs)>0", cat.Channel).Scan(&receipts))
	t.Log("authorized review receipts", receipts)
	if receipts != 11 {
		t.Fatal(receipts)
	}
}

func grantVisits(t *testing.T, a *Agent, visits ...ExchangeDraft) {
	c, e := a.AccessCatalog()
	must(t, e)
	c.Draft.Bindings = nil
	for _, x := range visits {
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: "exchange", ID: x.Ref.ID, Revision: x.Ref.Revision}, AI: "models", Models: []string{c.Channel}})
	}
	p, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(p.Token))
}

func TestInsightCrossBatchPublication(t *testing.T) {
	for _, different := range []bool{false, true} {
		t.Run(fmt.Sprintf("differentNext=%t", different), func(t *testing.T) {
			f := newInsightFixture(t)
			s := f.open()
			a := f.start(s)
			_, e := a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: f.url + "/v1", Model: "fixture", APIKey: "synthetic"})
			must(t, e)
			person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "走访人"})
			must(t, e)
			c, e := a.AccessCatalog()
			must(t, e)
			_, e = a.SaveInsightRule(InsightRule{Version: 1, Enabled: true, Frequency: "daily", Channel: c.Channel})
			must(t, e)
			var visits []ExchangeDraft
			for i := 0; i < 9; i++ {
				visits = append(visits, f.visit(s, person.Ref.ID, fmt.Sprintf("客户%d需要断网填单", i)))
			}
			grantVisits(t, a, visits...)
			now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.Local)
			run := func(index int, next string) Insight {
				a.chatClock = func() time.Time { return now }
				f.replies <- `{"lookup":{"kind":"exchange","query":"断网"}}`
				f.replies <- fmt.Sprintf(`{"kind":"opportunity","reason":"两位客户都需要离线录单","next":"%s","evidence":[{"index":1,"quote":"断网填单"},{"index":%d,"quote":"断网填单"}]}`, next, index)
				must(t, scanInsights(a, now))
				if len(f.wire) != 2 {
					t.Fatal("missing seed or lookup request", len(f.wire))
				}
				var seed, all []insightPart
				must(t, json.Unmarshal([]byte(<-f.wire), &seed))
				must(t, json.Unmarshal([]byte(<-f.wire), &all))
				if len(seed) != index-1 || len(all) != 9 {
					t.Fatal(seed, all)
				}
				t.Log("cited", seed[0].Text, all[index-1].Text)
				board, e := a.InsightBoard()
				must(t, e)
				if len(board) != 1 || len(board[0].Sources) != 2 {
					t.Fatal(board)
				}
				return board[0]
			}
			first := run(9, "核对断网需求")
			orig, e := a.OpenInsightSource(first.ID, 0)
			must(t, e)
			now = now.Add(time.Hour)
			must(t, scanInsights(a, now))
			if len(f.wire) != 0 {
				t.Fatal("daily limit bypassed")
			}
			must(t, s.db.Close())
			s = f.open()
			a = f.start(s)
			now = now.Add(23 * time.Hour)
			next := first.Next
			if different {
				next = "评估同步冲突"
			}
			second := run(2, next)
			if different {
				if second.ID == first.ID || second.Next != next || second.Sources[1] != first.Sources[0] || second.Sources[0] != first.Sources[1] {
					t.Fatal("different action suppressed", second)
				}
				return
			}
			if second.ID != first.ID || second.Sources[0] != first.Sources[0] || second.Sources[1] != first.Sources[1] {
				t.Fatal("unchanged pair reissued", first, second)
			}
			got, e := a.OpenInsightSource(first.ID, 0)
			must(t, e)
			if got != orig {
				t.Fatal("citation changed", got)
			}
			var pending int
			must(t, s.db.QueryRow("SELECT count(*) FROM insight_event WHERE pending").Scan(&pending))
			if pending != 0 {
				t.Fatal("duplicate left pending")
			}
			for i, x := range visits {
				if x.Ref.ID == first.Sources[1].ID {
					x.Body += "，新增场景"
					visits[i], e = s.SaveExchange(x)
					must(t, e)
				}
			}
			grantVisits(t, a, visits...)
			now = now.Add(24 * time.Hour)
			third := run(2, next)
			if third.ID == first.ID || third.Sources[0].ID != first.Sources[1].ID || third.Sources[0].Revision != 2 {
				t.Fatal("new revision suppressed", third)
			}
		})
	}
}

// A previously visible suggestion can predate the receipt. Losing a later
// transaction must neither erase that board nor claim the replacement.
func TestInsightPublicationRollback(t *testing.T) {
	s := testWorkspace(t)
	a := Insight{ID: "first", Kind: "waiting", Reason: "待回复", Next: "核对", Sources: []access.Ref{{Kind: "work_wait", ID: "w", Revision: 1, Part: "0"}}}
	raw, e := json.Marshal(a)
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO insight_run VALUES('first',1,2,'channel','policy','visible','[]','stamp',?)`, string(raw))
	must(t, e)
	publish := func(v *Insight, want string, abort bool) error {
		t.Helper()
		return s.transaction(func(tx *sql.Tx) error {
			state, body, e := publishInsight(tx, v)
			if e != nil {
				return e
			}
			if state != want || (body != "") != (state == "visible") {
				t.Fatalf("publication %q, want %q", state, want)
			}
			if abort {
				return ErrConflict
			}
			if state == "visible" {
				_, e = tx.Exec(`INSERT INTO insight_run VALUES(?,2,2,'channel','policy','visible','[]','stamp',?)`, v.ID, body)
			}
			return e
		})
	}
	a.ID = "replay"
	must(t, publish(&a, "duplicate", false))
	b := a
	b.ID = "second"
	b.Sources = []access.Ref{{Kind: "work_wait", ID: "w", Revision: 1, Part: "1"}}
	if e = publish(&b, "visible", true); e != ErrConflict {
		t.Fatal(e)
	}
	var id string
	must(t, s.db.QueryRow("SELECT id FROM insight_run WHERE state='visible'").Scan(&id))
	if id != "first" {
		t.Fatal("rollback lost first board", id)
	}
	must(t, publish(&b, "visible", false))
	must(t, publish(&a, "duplicate", false))
	must(t, s.db.QueryRow("SELECT id FROM insight_run WHERE state='visible'").Scan(&id))
	if id != "second" {
		t.Fatal("old result displaced current board", id)
	}
	must(t, publish(nil, "none", false))
	must(t, publish(&b, "duplicate", false))
	var count int
	must(t, s.db.QueryRow("SELECT count(*) FROM insight_run WHERE suggestion<>''").Scan(&count))
	if count != 0 {
		t.Fatal("withdrawn body restored")
	}
}
