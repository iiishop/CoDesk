package canvas

import (
	"encoding/json"
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/workspace"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrawingIntent(t *testing.T) {
	for _, q := range []string{"在画布中描述一下目前的甲公司", "把刚才那张图里的研发办公室移到左侧，加一条到甲项目的连线，再把标题改成研发进展", "删掉刚才新增的线，保留其他内容"} {
		if !workspace.DrawingRequested(q) {
			t.Errorf("not recognized: %s", q)
		}
	}
	for _, q := range []string{"画布如何创建？", "不要删除画布", "甲公司怎么样", "这张图怎么移动"} {
		if workspace.DrawingRequested(q) {
			t.Errorf("unsafe intent: %s", q)
		}
	}
}

func TestPrivateCanvasRoundTrip(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, e)
	defer bridge.Close()
	w := workspace.New(t.Context(), s.db)
	a, e := workspace.NewAgent(w, root, func() *pi.Bridge { return bridge })
	must(t, e)
	doc, e := w.SaveDocument(workspace.DocumentDraft{Title: "合成", Markdown: "甲公司 研发办公室 甲项目\n\nNEVER_PRIVATE"})
	must(t, e)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []json.RawMessage
			Model    string
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.Model != "fixture" || len(req.Messages) < 2 {
			t.Error("bad Pi request")
			w.WriteHeader(400)
			return
		}
		input := string(req.Messages[1])
		if strings.Contains(input, "NEVER_PRIVATE") {
			t.Error("unexpected paragraph")
		}
		delta := map[string]any{"role": "assistant", "content": "请核对画布建议"}
		finish := "stop"
		if len(req.Messages) == 2 {
			draft := `{"target":"new","title":"甲公司","changes":[{"action":"node","label":"甲公司"},{"action":"node","label":"研发办公室"},{"action":"node","label":"甲项目"}]}`
			switch {
			case strings.Contains(input, "删掉"):
				draft = `{"target":"last","changes":[{"action":"removeLine"}]}`
			case strings.Contains(input, "移到"):
				draft = `{"target":"last","title":"研发进展","changes":[{"action":"left","label":"研发办公室"},{"action":"line","label":"研发办公室","value":"甲项目"}]}`
			default:
				if !strings.Contains(input, "甲公司 研发办公室 甲项目") {
					t.Error("missing automatic lookup", input)
				}
			}
			delete(delta, "content")
			finish = "tool_calls"
			delta["tool_calls"] = []any{map[string]any{"index": 0, "id": "canvas", "type": "function", "function": map[string]string{"name": "codesk_stage", "arguments": `{"item":{"canvas":` + draft + `}}`}}}
		}
		data, _ := json.Marshal(delta)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"%s\"}],\"usage\":{\"prompt_tokens\":900,\"completion_tokens\":120,\"total_tokens\":1020}}\n\ndata: [DONE]\n\n", data, finish)
	}))
	defer api.Close()
	_, e = a.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "fixture", APIKey: "fixture-key"})
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = []workspace.AccessBinding{{Ref: access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}, AI: "models", Models: []string{cat.Channel}}}
	v, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	ask := func(task, q string) ChatPreview {
		cat, e := a.AccessCatalog()
		must(t, e)
		p, e := a.PlanChat(workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: task, Question: q, Scope: "private", Model: "fixture", BaseURL: api.URL})
		must(t, e)
		p.Request.Confirmed = true
		answer, e := a.Chat(p.Request)
		must(t, e)
		if !answer.Canvas || answer.Batch != nil {
			t.Fatal("missing canvas proposal", answer)
		}
		view, e := s.PreviewChatCanvas(task, "")
		must(t, e)
		return view
	}
	first := ask("new", "在画布中描述一下目前的甲公司")
	s.DiscardChatCanvas(first.Approval.Token)
	if _, e = s.ConfirmChatCanvas(first.Approval); e == nil {
		t.Fatal("discarded")
	}
	boards, e := s.List()
	must(t, e)
	if len(boards) != 0 {
		t.Fatal("premature create")
	}
	first, e = s.PreviewChatCanvas("new", "")
	must(t, e)
	receipt, e := s.ConfirmChatCanvas(first.Approval)
	must(t, e)
	if receipt.Focus == "" || len(first.Sources) != 1 {
		t.Fatal("missing provenance")
	}
	edit := ask("modify", "把刚才那张图里的研发办公室移到左侧，加一条到甲项目的连线，再把标题改成研发进展")
	if edit.Command.CanvasID != receipt.CanvasID || len(edit.Before) != 1 || len(edit.Command.Put) != 2 {
		t.Fatal("wrong impact", edit)
	}
	_, e = s.ConfirmChatCanvas(edit.Approval)
	must(t, e)
	remove := ask("remove", "删掉刚才新增的线，保留其他内容")
	if len(remove.Command.Remove) != 1 || remove.Command.Remove[0] != edit.Command.Put[1].ID {
		t.Fatal("wrong edge")
	}
	last, e := s.ConfirmChatCanvas(remove.Approval)
	must(t, e)
	state, e := s.Get(last.CanvasID)
	must(t, e)
	if state.Canvas.Title != "研发进展" || state.Canvas.Revision != 3 || len(state.Elements) != 3 {
		t.Fatal("incorrect update", state)
	}
	conflict := ask("conflict", "把刚才那张图里的研发办公室移到左侧，加一条到甲项目的连线，再把标题改成研发进展")
	apply(t, s, Command{OpID: "hand", CanvasID: last.CanvasID, Action: "rename", Title: "手动标题", BaseRevision: 3})
	if _, e = s.ConfirmChatCanvas(conflict.Approval); e == nil {
		t.Fatal("overwritten manual edit")
	}
	conflict, e = s.PreviewChatCanvas("conflict", "")
	must(t, e)
	cat, e = a.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = nil
	v, e = a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	if _, e = s.ConfirmChatCanvas(conflict.Approval); e == nil {
		t.Fatal("accepted after revocation")
	}
	must(t, s.db.Close())
	s = open(t, root)
	again, e := s.ConfirmChatCanvas(remove.Approval)
	must(t, e)
	if again != last {
		t.Fatal("receipt drift")
	}
	b, e := s.Get(last.CanvasID)
	must(t, e)
	if b.Canvas.Title != "手动标题" || len(b.Elements) != 3 || b.Canvas.Revision != 4 {
		t.Fatal(b)
	}
	apply(t, s, Command{OpID: "undo", CanvasID: last.CanvasID, BaseRevision: 4, Action: "undo"})
	b, e = s.Get(last.CanvasID)
	must(t, e)
	if len(b.Elements) != 4 {
		t.Fatal("undo lost edge")
	}
	apply(t, s, Command{OpID: "redo", CanvasID: last.CanvasID, BaseRevision: 5, Action: "redo"})
	b, e = s.Get(last.CanvasID)
	must(t, e)
	if len(b.Elements) != 3 {
		t.Fatal("redo failed")
	}
}
