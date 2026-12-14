package workspace

import (
	"encoding/json"
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAudiencePi(t *testing.T) { testAudiencePi(t, false) }

func TestCompoundPi(t *testing.T) { testAudiencePi(t, true) }

func testAudiencePi(t *testing.T, duplicate bool) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','甲'),('q',1,'person','乙'),('r',1,'person','甲、乙')")
	must(t, e)
	if duplicate {
		_, e = s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('s',1,'person','甲、乙')")
		must(t, e)
	}
	doc, e := s.SaveDocument(DocumentDraft{Title: "HIDDEN_TITLE", Markdown: "COMMON_1\n\nCTO_2\n\nNO_AI_3\n\nPRIVATE_4"})
	must(t, e)
	root := t.TempDir()
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	b, e := pi.Start(t.Context(), node, script, filepath.Join(root, "pi"))
	must(t, e)
	defer b.Close()
	a, e := NewAgent(s, root, func() *pi.Bridge { return b })
	must(t, e)
	history, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(history.SessionID, ChatMessage{ID: "m", Sender: "user", Text: "HISTORY_RAW"}))
	requests := make(chan string, 12)
	revoke := make(chan string, 1)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Model    string
			Stream   bool
			Messages []struct{ Content string }
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || q.Model != "fixture" || !q.Stream || len(q.Messages) != 2 || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("invalid model request")
			w.WriteHeader(400)
			return
		}
		text := q.Messages[1].Content
		requests <- q.Messages[0].Content + text
		if strings.Contains(q.Messages[0].Content, "建议知悉范围") {
			text = `{"include":["甲","甲、乙"],"exclude":["乙","甲、乙"]}`
		}
		select {
		case token := <-revoke:
			if e := a.ConfirmAccess(token); e != nil {
				t.Error(e)
			}
		default:
		}
		raw, _ := json.Marshal(map[string]any{"id": "test", "object": "chat.completion.chunk", "model": "fixture", "created": 1, "choices": []any{map[string]any{"index": 0, "delta": map[string]string{"role": "assistant", "content": text}, "finish_reason": "stop"}}})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", raw)
	}))
	defer api.Close()
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "fixture", APIKey: "synthetic"})
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	var refs []access.Ref
	for _, i := range c.Items {
		if i.Ref.ID == doc.Ref.ID {
			people := []string{"p", "q"}
			ai := "models"
			models := []string{c.Channel}
			switch i.Ref.Part {
			case "2":
				people = []string{"p"}
			case "3":
				ai = "deny"
				models = nil
			case "4":
				people = []string{}
			}
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: i.Ref, Override: &people, AI: ai, Models: models})
			if i.Selectable {
				refs = append(refs, i.Ref)
			}
		}
	}
	if len(refs) != 4 {
		t.Fatal("missing paragraph catalog", refs)
	}
	draft, e := a.SuggestScope("允许甲，排除乙")
	must(t, e)
	if len(draft.Scope.Include) != 1 || len(draft.Scope.Exclude) != 1 {
		t.Fatal(draft)
	}
	preview, e := a.PreviewAccess(c.Draft)
	must(t, e)
	req := ReportRequest{Version: c.Draft.Version, Refs: refs, Channel: c.Channel}
	if _, e = a.GenerateReport(req); e == nil || len(requests) != 0 {
		t.Fatal("draft granted")
	}
	must(t, a.ConfirmAccess(preview.Token))
	if a.ConfirmAccess(preview.Token) == nil {
		t.Fatal("replay")
	}
	c, e = a.AccessCatalog()
	must(t, e)
	req.Version = c.Draft.Version
	if _, err := a.SuggestScopeFrom(req); err == nil || len(requests) != 0 {
		t.Fatal("unconfirmed suggestion")
	}
	req.Confirmed = true
	suggestion, err := a.SuggestScopeFrom(req)
	must(t, err)
	if len(suggestion.Unresolved) != 1 || strings.Contains(suggestion.Unresolved[0], "甲、乙") {
		t.Fatalf("ambiguous model list must require private review: %+v", suggestion)
	}
	if len(suggestion.Scope.Include) != 1 || len(suggestion.Refs) != 3 || len(requests) != 1 || strings.Contains(<-requests, "NO_AI_3") {
		t.Fatal("bad suggestion", suggestion)
	}
	after, err := a.AccessCatalog()
	must(t, err)
	if after.Draft.Version != req.Version {
		t.Fatal("suggestion wrote policy")
	}
	if suggestion.Scope.Name != "" || suggestion.Scope.Description != "" || suggestion.Scope.Include[0].ID != "p" || len(suggestion.Scope.Exclude) != 1 || suggestion.Scope.Exclude[0].ID != "q" {
		t.Fatal("model prose contaminated policy fields or suggested people")
	}
	suggestion.Scope.Name = "已审阅"
	after.Draft.Scopes = append(after.Draft.Scopes, suggestion.Scope)
	reviewed, err := a.PreviewAccess(after.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(reviewed.Token))
	var stored bool
	must(t, s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM access_policy WHERE instr(policy,'PRIVATE_4')>0)").Scan(&stored))
	if stored {
		t.Fatal("source persisted in scope")
	}
	c, e = a.AccessCatalog()
	must(t, e)
	req.Version = c.Draft.Version
	for _, aud := range [][]string{nil, {"p"}, {"q"}, {"p", "q"}} {
		req.Audience = aud
		req.Confirmed = len(aud) > 0
		out, e := a.GenerateReport(req)
		must(t, e)
		if len(requests) != 1 {
			t.Fatal("request count")
		}
		check := func(text string) {
			t.Helper()
			if !strings.Contains(text, "COMMON_1") || strings.Contains(text, "NO_AI_3") || strings.Contains(text, "HISTORY_RAW") || strings.Contains(text, "HIDDEN_TITLE") || strings.Contains(text, "CTO_2") != (len(aud) == 0 || len(aud) == 1 && aud[0] == "p") || strings.Contains(text, "PRIVATE_4") != (len(aud) == 0) {
				t.Fatal("wrong audience", aud, text)
			}
		}
		check(<-requests)
		check(out.Body)
		viewed, e := a.ViewReport(out.Token)
		must(t, e)
		check(viewed.Body)
		body, e := a.ExportReport(out.Token)
		if len(aud) == 0 {
			if e == nil || body != "" {
				t.Fatal("relabeled")
			}
		} else {
			must(t, e)
			check(body)
		}
		if len(aud) == 2 {
			req.Confirmed = false
			if _, e = a.GenerateReport(req); e == nil {
				t.Fatal("unconfirmed")
			}
			req.Confirmed = true
			req.Channel = "other"
			if _, e = a.GenerateReport(req); e == nil || len(requests) > 0 {
				t.Fatal("wrong model")
			}
			req.Channel = c.Channel
			bindings := c.Draft.Bindings
			c.Draft.Bindings = nil
			v, e := a.PreviewAccess(c.Draft)
			must(t, e)
			revoke <- v.Token
			if result, e := a.GenerateReport(req); e == nil || result.Body != "" || len(requests) != 1 {
				t.Fatal("late result", e)
			}
			if body, e = a.ExportReport(out.Token); e == nil || body != "" {
				t.Fatal("revoked export")
			}
			if _, e = a.ViewReport(out.Token); e == nil {
				t.Fatal("revoked view")
			}
			<-requests
			// Restore the original policy and generate a fresh copy before editing.
			c, e = a.AccessCatalog()
			must(t, e)
			c.Draft.Bindings = bindings
			v, e = a.PreviewAccess(c.Draft)
			must(t, e)
			must(t, a.ConfirmAccess(v.Token))
			c, e = a.AccessCatalog()
			must(t, e)
			req.Version = c.Draft.Version
			fresh, e := a.GenerateReport(req)
			must(t, e)
			check(<-requests)
			_, e = s.SaveDocument(DocumentDraft{Ref: doc.Ref, Title: "HIDDEN_TITLE", Markdown: "NO_AI_3\n\nCOMMON_1"})
			must(t, e)
			if _, e = a.ExportReport(fresh.Token); e == nil {
				t.Fatal("reorder survived export")
			}
			if _, e = a.GenerateReport(req); e == nil || len(requests) != 0 {
				t.Fatal("reordered stale selection")
			}
			_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "other", APIKey: "synthetic"})
			must(t, e)
			updated, e := a.AccessCatalog()
			must(t, e)
			if updated.Channel == c.Channel {
				t.Fatal("model switch reused channel")
			}
			if _, e = a.GenerateReport(req); e == nil || len(requests) != 0 {
				t.Fatal("old model invoked")
			}
			history, e = a.GetChatHistory()
			must(t, e)
			if len(history.Messages) != 1 || history.Messages[0].Text != "HISTORY_RAW" {
				t.Fatal("history contamination")
			}
		}
	}
}

func TestBriefAudience(t *testing.T) {
	s := testWorkspace(t)
	_, err := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES('p',1,'person','CTO'),('q',1,'person','市场部成员')")
	must(t, err)
	applyFollow(t, s, localAssignment(t, s, "report", "请2026-12-17提交方案", []AssignmentRow{{ID: "test", Kind: "work", Title: "方案", Quote: "2026-12-17提交方案", Due: day, Deliverable: "CTO_ONLY"}}))
	a, requests := assignmentAgent(t, s)
	c, err := a.AccessCatalog()
	must(t, err)
	var refs []access.Ref
	for _, item := range c.Items {
		r := item.Ref
		if r.Kind != "conversation_message" && r.Kind != "work_item" && r.Kind != "work_due" && r.Kind != "work_deliverable" && r.Kind != "work_field" && r.Kind != "work_evidence" {
			continue
		}
		ids := []string{"p", "q"}
		if r.Kind == "work_deliverable" {
			ids = []string{"p"}
		}
		if r.Kind == "work_field" {
			ids = []string{}
		}
		grant := AccessBinding{Ref: r, Override: &ids, AI: "models", Models: []string{c.Channel}}
		if r.Kind == "work_evidence" {
			grant.AI = "deny"
			grant.Models = nil
		}
		c.Draft.Bindings = append(c.Draft.Bindings, grant)
		if item.Selectable && r.Kind != "conversation_message" {
			refs = append(refs, r)
		}
	}
	v, err := a.PreviewAccess(c.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(v.Token))
	c, err = a.AccessCatalog()
	must(t, err)
	req := ReportRequest{Refs: refs, Version: c.Draft.Version, Channel: c.Channel, Audience: []string{"p"}}
	if _, err = a.GenerateBriefReport("daily", req); err == nil || len(requests) != 0 {
		t.Fatal("unconfirmed")
	}
	req.Confirmed = true
	if _, err = a.GenerateBriefReport("other", req); err == nil || len(requests) != 0 {
		t.Fatal("unknown period")
	}
	var last string
	for _, period := range []string{"daily", "weekly"} {
		for _, aud := range [][]string{nil, {"p"}, {"q"}, {"p", "q"}} {
			req.Audience = aud
			out, err := a.GenerateBriefReport(period, req)
			must(t, err)
			if len(requests) != 1 {
				t.Fatal("request count")
			}
			view, err := a.ViewReport(out.Token)
			must(t, err)
			for _, text := range []string{<-requests, out.Body, view.Body} {
				if !strings.Contains(text, day) || strings.Contains(text, "CTO_ONLY") != (len(aud) == 0 || len(aud) == 1 && aud[0] == "p") || strings.Contains(text, "方案") != (len(aud) == 0) {
					t.Fatal(period, aud, text)
				}
			}
			body, err := a.ExportReport(out.Token)
			if len(aud) == 0 {
				if err == nil || body != "" {
					t.Fatal("private export")
				}
			} else {
				must(t, err)
				if body != view.Body {
					t.Fatal(body)
				}
			}
			last = out.Token
		}
	}
	c.Draft.Bindings = nil
	v, err = a.PreviewAccess(c.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(v.Token))
	if body, err := a.ExportReport(last); err == nil || body != "" {
		t.Fatal("revoked export")
	}
}
