package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"strings"
	"testing"
)

func TestChatContextBoundary(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "fixture-key"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	q := ChatRequest{Scope: "private", Task: "next", Question: "项目呢", Model: cfg.Model, BaseURL: cfg.BaseURL, Channel: cat.Channel, Version: cat.Draft.Version, SessionID: h.SessionID}
	m := ChatMessage{ID: "original", Sender: "user", Text: "合成项目甲", Task: "first"}
	must(t, a.AppendChatMessage(h.SessionID, m))
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "untrusted", Sender: "assistant", Text: "项目猜测", Task: m.Task}))
	check := func(n int) ChatPlan {
		t.Helper()
		p, e := a.PlanChat(q)
		must(t, e)
		if len(p.Context) != n || n > 0 && p.Context[0].Text != m.Text {
			t.Fatal(p.Context)
		}
		return p
	}
	check(0)
	hidden, e := a.SearchChat(ChatQuery{Query: "项目猜测", Kinds: []string{"chat"}})
	must(t, e)
	if hidden.Incomplete || len(hidden.Hits) != 0 {
		t.Fatal(hidden)
	}
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES(?,?,?,?,?,?,NULL)", m.Task, "completed", h.SessionID, q.Channel, q.Version, "[]")
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_review VALUES(?,?,NULL,'answer',NULL)", m.Task, sum([]byte(m.Text)))
	must(t, e)
	check(0) // old clients cannot display context
	q.IncludeHistory = true
	check(0)
	lookupFixture(t, s, &q, modelLookup{Scope: "history", Query: "项目"})
	check(1)
	q.Excluded = []access.Ref{{Kind: "chat", ID: m.ID}}
	check(0)
	q.Excluded = nil
	q.ManualOnly = true
	check(0)
	q.ManualOnly = false
	next, e := a.SwitchChatSession(h.SessionID, "")
	must(t, e)
	prior, e := a.SearchChat(ChatQuery{SessionID: next, Query: "项目猜测", Kinds: []string{"chat"}})
	must(t, e)
	if prior.Incomplete || len(prior.Hits) != 1 || prior.Hits[0].SessionID != h.SessionID || prior.Hits[0].State != "assistant" {
		t.Fatal(prior)
	}
	if next == h.SessionID {
		t.Fatal("reused session")
	}
	sessions, e := a.ChatSessions()
	must(t, e)
	if len(sessions) != 2 || sessions[0].ID != next || !sessions[0].Active || sessions[1].Active {
		t.Fatal(sessions)
	}
	a, e = NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	recovered, e := a.GetChatHistory()
	must(t, e)
	if recovered.SessionID != next || len(recovered.Messages) > 0 {
		t.Fatal("active pointer lost")
	}
	q.SessionID = next
	lookupFixture(t, s, &q, modelLookup{Scope: "history", Query: "项目"})
	check(0)
	if a.AppendChatMessage(h.SessionID, m) == nil || a.AppendChatMessage(next, m) == nil {
		t.Fatal("cross session")
	}
	must(t, a.SetChatMemory(m.ID, q.Channel, "allow"))
	p := check(1)
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES('next','completed',?,?,?,'[]',NULL)", next, q.Channel, q.Version)
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_review VALUES('next',?,NULL,'answer',NULL)", sum([]byte(q.Question)))
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO agent_context VALUES('next','{"memory":["original"]}')`)
	must(t, e)
	must(t, a.AppendChatMessage(next, ChatMessage{ID: "derived", Sender: "assistant", Text: "合成项目甲派生", Task: "next"}))
	assertVisible := func(want bool) {
		h, e := a.GetChatHistory()
		must(t, e)
		if len(h.Messages) != 1 || strings.Contains(h.Messages[0].Text, "项目甲") != want {
			t.Fatal("derived history", h)
		}
	}
	assertVisible(true)
	must(t, a.SetChatMemory(m.ID, q.Channel, "forget"))
	assertVisible(false)
	if a.disclosure.chat.token == p.Request.Token {
		t.Fatal("live stale token")
	}
	check(0)
	if _, e = a.SwitchChatSession(h.SessionID, next); e == nil {
		t.Fatal("stale switch")
	}
	_, e = a.SwitchChatSession(next, h.SessionID)
	must(t, e)
	restored, e := a.GetChatHistory()
	must(t, e)
	if len(restored.Messages) != 2 {
		t.Fatal(restored)
	}
	q.SessionID = h.SessionID
	lookupFixture(t, s, &q, modelLookup{Scope: "history", Query: "项目"})
	check(0)
	file, e := a.storeInput(h.SessionID, "file", "临时", "合成")
	must(t, e)
	cleared, e := a.ClearChatHistory(h.SessionID)
	must(t, e)
	if _, e = a.SwitchChatSession(cleared, h.SessionID); e == nil {
		t.Fatal("revived cleared session")
	}
	if _, ok := a.inputs.items[file.ID]; ok {
		t.Fatal("cleared file retained")
	}
}

func TestChatSearchPaging(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	for range 54 {
		_, e = s.SaveDocument(DocumentDraft{Title: "合成测试", Markdown: "检索关键字"})
		must(t, e)
	}
	full, e := a.SearchChat(ChatQuery{Query: "关键字"})
	must(t, e)
	if full.Incomplete || full.Next == "" {
		t.Fatal("unqualified full search")
	}
	q := ChatQuery{Query: "检 关键字", Kinds: []string{"document"}}
	first, e := a.SearchChat(q)
	must(t, e)
	if len(first.Hits) != 50 || first.Next == "" {
		t.Fatal(len(first.Hits))
	}
	q.Cursor = first.Next
	last, e := a.SearchChat(q)
	must(t, e)
	if len(last.Hits) != 4 || last.Next != "" || !strings.Contains(last.Hits[0].Snippet, "关键字") {
		t.Fatal(last)
	}
	q.Query = "其他"
	if _, e = a.SearchChat(q); e == nil {
		t.Fatal("cursor reused")
	}
}

func testMixedChat(t *testing.T, a *Agent, makeReq func(string, string) ChatRequest, requests <-chan string) {
	q := makeReq("mixed-first", "合成预览上轮")
	must(t, a.AppendChatMessage(q.SessionID, ChatMessage{ID: "mixed-msg", Task: q.Task, Sender: "user", Text: q.Question}))
	send := func(plan ChatPlan) {
		t.Helper()
		plan.Request.Confirmed = true
		if _, e := a.Chat(plan.Request); e != nil {
			t.Fatal(e)
		}
		select {
		case raw := <-requests:
			want, e := chatInput(plan.Request.Question, plan.Parts, plan.Context)
			must(t, e)
			if raw != want {
				t.Fatal("preview drift", raw)
			}
		default:
			t.Fatal("no request")
		}
	}
	q.ManualOnly = true
	p, e := a.PlanChat(q)
	must(t, e)
	send(p)
	q = makeReq("mixed-next", "合成预览追问")
	file, e := a.PrepareChatInput(ChatInputRequest{SessionID: q.SessionID, Task: q.Task, Name: "合成.md", Data: base64.StdEncoding.EncodeToString([]byte("合成表格内容"))})
	must(t, e)
	if file.State != "ready" {
		t.Fatal(file)
	}
	invalid, e := a.PrepareChatInput(ChatInputRequest{SessionID: q.SessionID, Task: q.Task, Name: "错误.pdf", Data: "YmFk"})
	must(t, e)
	if invalid.ID != "" || invalid.State != "invalid" {
		t.Fatal(invalid)
	}
	q.IncludeHistory = true
	q.Inputs = []string{file.ID}
	lookupFixture(t, a.s, &q, modelLookup{Scope: "history", Query: "合成预览上轮"})
	p, e = a.PlanChat(q)
	must(t, e)
	if len(p.Context) != 2 || p.Context[0].Text != file.Text || p.Context[1].ID != "mixed-msg" || len(requests) != 0 {
		t.Fatal(p.Context)
	}
	send(p)
	q.Task = "removed"
	q.LookupOf = ""
	p, e = a.PlanChat(q)
	must(t, e)
	must(t, a.DiscardChatInput(file.ID))
	p.Request.Confirmed = true
	if _, e = a.Chat(p.Request); e == nil || len(requests) != 0 {
		t.Fatal("removed sent")
	}
	if _, e = a.PlanChat(q); e == nil {
		t.Fatal("missing attachment silently dropped")
	}
}

func TestChatLegacySessionMigration(t *testing.T) {
	s := testWorkspace(t)
	_, err := s.db.Exec(`CREATE TABLE agent_chat_session(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL UNIQUE);
 INSERT INTO agent_chat_session VALUES(1,'legacy');
 CREATE TABLE agent_chat_message(seq INTEGER PRIMARY KEY,session TEXT REFERENCES agent_chat_session(id),id TEXT UNIQUE,sender TEXT,body TEXT,task TEXT,scope_label TEXT,status_note TEXT);
 INSERT INTO agent_chat_message VALUES(37,'legacy','old','user','旧会话','','','');`)
	must(t, err)
	a, err := NewAgent(s, t.TempDir(), nil)
	must(t, err)
	id, err := a.SwitchChatSession("legacy", "")
	must(t, err)
	if _, err = a.SwitchChatSession(id, "legacy"); err != nil {
		t.Fatal(err)
	}
	h, err := a.GetChatHistory()
	must(t, err)
	if len(h.Messages) != 1 || h.Messages[0].Text != "旧会话" {
		t.Fatal(h)
	}
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM pragma_foreign_key_check").Scan(&n))
	if n != 0 {
		t.Fatal("broken FK")
	}
}

func TestHistoryMasksRevokedAnswer(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "fixture-key"})
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	d, e := s.SaveDocument(DocumentDraft{Title: "私有", Markdown: "撤权后隐藏"})
	must(t, e)
	grant := func(allowed bool) DisclosureCatalog {
		c, e := a.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		if allowed {
			c.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: d.Ref.ID, Revision: 1}, AI: "models", Models: []string{c.Channel}}}
		}
		v, e := a.PreviewAccess(c.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(v.Token))
		c, e = a.AccessCatalog()
		must(t, e)
		return c
	}
	c := grant(true)
	raw, e := json.Marshal([]access.Ref{{Kind: "paragraph", ID: d.Ref.ID, Part: "1", Revision: 1}})
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES(?,?,?,?,?,?,NULL)", "test", "completed", h.SessionID, c.Channel, c.Draft.Version, string(raw))
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "user", Task: "test", Sender: "user", Text: "问题"}))
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "answer", Task: "test", Sender: "assistant", Text: d.Markdown, StatusNote: d.Markdown, ScopeLabel: d.Title}))
	check := func(visible bool) {
		h, e := a.GetChatHistory()
		must(t, e)
		if len(h.Messages) != 2 || h.Messages[0].Text != "问题" {
			t.Fatal(h)
		}
		m := h.Messages[1]
		if (m.Text == d.Markdown) != visible || !visible && (m.ScopeLabel != "" || strings.Contains(m.StatusNote, d.Markdown)) {
			t.Fatal("stale answer", m)
		}
	}
	check(true)
	q := ChatQuery{Kinds: []string{"chat"}, Query: d.Markdown}
	page, e := a.SearchChat(q)
	must(t, e)
	if page.Incomplete || len(page.Hits) != 1 || page.Hits[0].State != "assistant" || !strings.Contains(page.Hits[0].Title, "非事实") {
		t.Fatal(page)
	}
	hit := page.Hits[0]
	original, e := a.OpenChatHit(hit.Ref, hit.Locator)
	must(t, e)
	if original.Body != d.Markdown {
		t.Fatal(original)
	}
	for _, x := range []access.Ref{{ID: d.Ref.ID, Kind: "document"}, {ID: "user", Kind: "chat"}} {
		q.Excluded = []access.Ref{x}
		page, e = a.SearchChat(q)
		must(t, e)
		if page.Incomplete || len(page.Hits) != 0 {
			t.Fatal(page)
		}
	}
	grant(false)
	check(false)
	q.Excluded = nil
	page, e = a.SearchChat(q)
	must(t, e)
	if page.Incomplete || len(page.Hits) != 0 {
		t.Fatal(page)
	}
	if _, e = a.OpenChatHit(hit.Ref, hit.Locator); e != access.ErrRestricted {
		t.Fatal(e)
	}
}

func TestHistoryCaptureExclusion(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "fixture-key"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	const text = "本人为林某"
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{Sender: "user", ID: "original", Task: "capture", Text: text}))
	conv := conversation{s: s, question: text, stamp: "2026-12-13T12:00:00+08:00"}
	tool := conv.privateTool(nil)
	_, e = tool(t.Context(), "codesk_search", json.RawMessage(`{"query":"本人"}`))
	must(t, e)
	_, e = tool(t.Context(), "codesk_stage", json.RawMessage(grounded(standaloneEvent("姓名", ""), captureBasis{Actor: "本人", Event: "姓名"})))
	must(t, e)
	must(t, conv.validatePrivate())
	must(t, s.transaction(func(tx *sql.Tx) error { return conv.submit(tx, "capture") }))
	reviewCapture(t, s, *conv.result.Batch, "apply")
	c, e := a.AccessCatalog()
	must(t, e)
	var source access.Ref
	for _, item := range c.Items {
		if item.Ref.Kind == "conversation_message" {
			source = item.Ref
		}
	}
	c.Draft.Bindings = []AccessBinding{{Ref: source, AI: "models", Models: []string{c.Channel}}}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES('capture','completed',?,?,?,'[]',?)", h.SessionID, c.Channel, c.Draft.Version, conv.result.Batch.ID)
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_review VALUES('capture',?,NULL,'answer',NULL)", sum([]byte(text)))
	must(t, e)
	q := ChatRequest{SessionID: h.SessionID, Channel: c.Channel, Version: c.Draft.Version, Model: cfg.Model, BaseURL: cfg.BaseURL, IncludeHistory: true, Task: "next", Question: "我叫什么", Scope: "private"}
	lookupFixture(t, s, &q, modelLookup{Scope: "history", Query: "林某"})
	for _, exclude := range [][]access.Ref{nil, {source}, {{Kind: "chat", ID: "original"}}} {
		q.Excluded = exclude
		p, e := a.PlanChat(q)
		must(t, e)
		if len(p.Parts)+len(p.Context) != 1-len(exclude) {
			t.Errorf("origin replay %v %v %v", exclude, p.Parts, p.Context)
		}
	}
	q.Excluded = nil
	must(t, a.SetChatMemory("original", c.Channel, "forget"))
	p, e := a.PlanChat(q)
	must(t, e)
	if len(p.Parts)+len(p.Context) != 0 {
		t.Error("forgotten original returned")
	}
}

// Seed a completed structured lookup when testing the local planner without Pi.
// TestModelOwnsTurn exercises the same receipt through the real bridge.
func lookupFixture(t *testing.T, s *Service, q *ChatRequest, l modelLookup) {
	t.Helper()
	id := rand.Text()
	l.Purpose = "private"
	raw, e := json.Marshal(chatSelection{Lookup: &l})
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES(?,'completed',?,?,?,'[]',NULL)", id, q.SessionID, q.Channel, q.Version)
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_review VALUES(?,?,NULL,'lookup',NULL)", id, sum([]byte(q.Question)))
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_context VALUES(?,?)", id, string(raw))
	must(t, e)
	q.LookupOf = id
}
