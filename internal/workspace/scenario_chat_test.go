package workspace

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
)

type researchDesk struct {
	*Agent
	cfg      ModelSettings
	session  string
	requests chan string
	refs     []access.Ref
}

// Only the remote model is replaced. Capture the entire wire request after
// Pi has serialized tools, system instructions and user content.
func researchFixture(t *testing.T) *researchDesk {
	s, _ := firstDay(t)
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, e)
	t.Cleanup(func() { bridge.Close() })
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return bridge })
	must(t, e)
	a.chatClock = func() time.Time { return time.Date(2026, 12, 16, 12, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	h, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "old", Sender: "user", Text: "NEVER_HISTORY"}))
	d := &researchDesk{Agent: a, session: h.SessionID, requests: make(chan string, 16)}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		d.requests <- string(data)
		var req struct {
			Model    string
			Stream   bool
			Messages []struct{ Content json.RawMessage }
		}
		if err != nil || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic" || json.Unmarshal(data, &req) != nil || !req.Stream || req.Model != "fixture" || len(req.Messages) != 2 || strings.Contains(string(data), "NEVER_") {
			t.Error("invalid model envelope or unselected content")
			w.WriteHeader(400)
			return
		}
		if strings.Contains(string(data), "模拟拒绝") {
			http.Error(w, "denied", 403)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: "+`{"id":"a","choices":[{"index":0,"delta":{"role":"assistant","content":"V2 比 V1 高，缺少样本量。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"completion_tokens":120,"total_tokens":1020}}`+"\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(api.Close)
	d.cfg = ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "fixture", APIKey: "synthetic"}
	_, e = a.SetModelConfig(d.cfg)
	must(t, e)
	for i, text := range []string{"NEVER_LOCAL", "V1 识别率 80%", "V2 识别率 90%"} {
		doc, e := s.SaveDocument(DocumentDraft{Title: fmt.Sprintf("NEVER_TITLE_%d", i), Markdown: text + "\n\nNEVER_OTHER"})
		must(t, e)
		d.refs = append(d.refs, access.Ref{Kind: "paragraph", ID: doc.Ref.ID, Part: "1", Revision: doc.Ref.Revision})
	}
	d.allow(t, true)
	return d
}

func (d *researchDesk) plan(t *testing.T, id, goal string) ChatRequest {
	t.Helper()
	c, e := d.AccessCatalog()
	must(t, e)
	q := ChatRequest{Task: id, Question: goal, Scope: "private", SessionID: d.session, Model: d.cfg.Model, BaseURL: d.cfg.BaseURL, Version: c.Draft.Version, Channel: c.Channel, ManualOnly: true, Sources: d.refs[1:], Excluded: d.refs[:1]}
	p, e := d.PlanChat(q)
	must(t, e)
	if len(d.requests) != 0 || p.Request.Token == "" || !slices.Equal(p.Parts, []string{"V1 识别率 80%", "V2 识别率 90%"}) || len(p.Context) != 0 {
		t.Fatal(p)
	}
	return p.Request
}

func (d *researchDesk) answer(t *testing.T, q ChatRequest) {
	t.Helper()
	q.Confirmed = true
	ans, e := d.Chat(q)
	must(t, e)
	if ans.Text != "V2 比 V1 高，缺少样本量。" || ans.Batch != nil || ans.Canvas || len(d.requests) != 1 {
		t.Fatal(ans, len(d.requests))
	}
	var wire struct {
		Messages []struct{ Content json.RawMessage }
	}
	must(t, json.Unmarshal([]byte(<-d.requests), &wire))
	var content []struct{ Text string }
	must(t, json.Unmarshal(wire.Messages[1].Content, &content))
	var input map[string]json.RawMessage
	if len(content) != 1 {
		t.Fatal(content)
	}
	must(t, json.Unmarshal([]byte(content[0].Text), &input))
	var goal string
	var sources []string
	must(t, json.Unmarshal(input["question"], &goal))
	must(t, json.Unmarshal(input["sources"], &sources))
	if goal != q.Question || len(input) != 2 || !slices.Equal(sources, []string{"V1 识别率 80%", "V2 识别率 90%"}) {
		t.Fatal(input)
	}
	status, e := d.ChatStatus(q.Task)
	must(t, e)
	if status != "completed" {
		t.Fatal(status)
	}
	if _, e = d.Chat(q); e == nil || len(d.requests) != 0 {
		t.Fatal("replayed consumed token")
	}
}

func TestResearch(t *testing.T) {
	d := researchFixture(t)
	before := jobRows(t, d.s)
	q := d.plan(t, "research", "比较两版识别方案，哪些结论还缺依据？")
	if _, e := d.Chat(q); e == nil || len(d.requests) != 0 {
		t.Fatal("unconfirmed dispatch")
	}
	d.answer(t, q)
	if jobRows(t, d.s) != before {
		t.Fatal("question wrote business data")
	}
}

func TestAccessRecovery(t *testing.T) {
	d := researchFixture(t)
	before := jobRows(t, d.s)
	const goal = "只用剩下两项继续。刚才的修改生效了吗？"
	q := d.plan(t, "repair", goal)
	q.Token = ""
	q.Excluded = nil
	q.Sources = d.refs
	plan, e := d.PlanChat(q)
	must(t, e)
	if !slices.Equal(plan.Blocked, []int{0}) || plan.Request.Token != "" || len(plan.Parts) != 0 || len(d.requests) != 0 {
		t.Fatal(plan)
	}
	denied := func(q ChatRequest) {
		t.Helper()
		q.Confirmed = true
		if _, e := d.Chat(q); e == nil || len(d.requests) != 0 || jobRows(t, d.s) != before {
			t.Fatal("stale preview accepted", q.Task, e)
		}
	}
	q = d.plan(t, "expired", goal)
	d.mu.Lock()
	d.disclosure.chat.until = time.Now().Add(-time.Second)
	d.mu.Unlock()
	denied(q)
	q = d.plan(t, "revoked", goal)
	d.allow(t, false)
	denied(q)
	d.allow(t, true)
	q = d.plan(t, "switched", goal)
	other := d.cfg
	other.Model = "replacement"
	_, e = d.SetModelConfig(other)
	must(t, e)
	denied(q)
	_, e = d.SetModelConfig(d.cfg)
	must(t, e)
	d.allow(t, true)
	q = d.plan(t, "stale", goal)
	old := d.refs[1]
	updated, e := d.s.SaveDocument(DocumentDraft{Ref: Ref{Kind: "document", ID: old.ID, Revision: old.Revision}, Title: "NEVER_NEW_TITLE", Markdown: "V1 识别率 80%\n\nNEVER_UPDATED"})
	must(t, e)
	denied(q)
	d.refs[1].Revision = updated.Ref.Revision
	d.allow(t, true)
	q = d.plan(t, "refused", "模拟拒绝")
	q.Confirmed = true
	if _, e = d.Chat(q); e == nil || len(d.requests) != 1 || jobRows(t, d.s) != before {
		t.Fatal("model refusal", e, len(d.requests))
	}
	<-d.requests
	state, e := d.ChatStatus(q.Task)
	must(t, e)
	// A dispatched model error is unknown. Reconcile, never retry the old task.
	batches, e := d.s.BatchesByTask(q.Task)
	must(t, e)
	if state != "unknown" || len(batches) != 0 || len(d.requests) != 0 {
		t.Fatal(state)
	}
	d.answer(t, d.plan(t, "recovered", goal))
	if jobRows(t, d.s) != before {
		t.Fatal("unexpected write after recovery")
	}
}

func (d *researchDesk) allow(t *testing.T, grant bool) {
	c, e := d.AccessCatalog()
	must(t, e)
	c.Draft.Bindings = nil
	if grant {
		for _, r := range d.refs[1:] {
			r.Kind = "document"
			r.Part = ""
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}})
		}
	}
	p, e := d.PreviewAccess(c.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(p.Token))
}
