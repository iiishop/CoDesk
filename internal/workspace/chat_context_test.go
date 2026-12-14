package workspace

import (
	"encoding/base64"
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
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES(?,?,?,?,?,?,NULL)", m.Task, "completed", h.SessionID, q.Channel, q.Version, "[]")
	must(t, e)
	_, e = s.db.Exec("INSERT INTO agent_chat_review VALUES(?,?,NULL,'answer',NULL)", m.Task, sum([]byte(m.Text)))
	must(t, e)
	check(0) // old clients cannot display context
	q.IncludeHistory = true
	check(1)
	q.Excluded = []access.Ref{{Kind: "chat", ID: m.ID}}
	check(0)
	q.Excluded = nil
	q.ManualOnly = true
	check(0)
	q.ManualOnly = false
	next, e := a.SwitchChatSession(h.SessionID, "")
	must(t, e)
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
	check(0)
	if a.AppendChatMessage(h.SessionID, m) == nil || a.AppendChatMessage(next, m) == nil {
		t.Fatal("cross session")
	}
	must(t, a.SetChatMemory(m.ID, q.Channel, "allow"))
	p := check(1)
	must(t, a.SetChatMemory(m.ID, q.Channel, "forget"))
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
	if !full.Incomplete || full.Next == "" {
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
	p, e = a.PlanChat(q)
	must(t, e)
	if len(p.Context) != 2 || p.Context[0].Text != file.Text || p.Context[1].ID != "mixed-msg" || len(requests) != 0 {
		t.Fatal(p.Context)
	}
	send(p)
	q.Task = "removed"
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
