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
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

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
	doc, e := w.SaveDocument(workspace.DocumentDraft{Title: "合成", Markdown: "甲公司 研发办公室 甲项目\n\n  \n\nNEVER_PRIVATE"})
	must(t, e)
	var answerOnly atomic.Bool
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
		if !strings.Contains(string(req.Messages[0]), "heading") || !strings.Contains(string(req.Messages[0]), "NEW board only") {
			t.Error("wrong drawing policy")
		}
		input := string(req.Messages[1])
		if strings.Contains(input, "NEVER_PRIVATE") {
			t.Error("unexpected paragraph")
		}
		delta := map[string]any{"role": "assistant", "content": "请核对画布建议"}
		finish := "stop"
		if len(req.Messages) == 2 && !answerOnly.Load() {
			draft := `{"target":"new","title":"甲公司概览","changes":[{"action":"heading","label":"甲公司概览"},{"action":"node","label":"甲公司"},{"action":"node","label":"研发办公室"},{"action":"node","label":"甲项目"}]}`
			switch {
			case strings.Contains(input, "任职图"):
				draft = strings.ReplaceAll(draft, "甲项目", "林夏")
			case strings.Contains(input, "删掉"):
				draft = `{"target":"last","changes":[{"action":"removeLine"}]}`
			case strings.Contains(input, "移到"):
				draft = `{"target":"last","changes":[{"action":"heading","label":"研发进展"},{"action":"left","label":"研发办公室"},{"action":"line","label":"研发办公室","value":"甲项目"}]}`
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
	cat, e = a.AccessCatalog()
	must(t, e)
	blank := workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: "blank", Question: "核对", Scope: "private", Model: "fixture", BaseURL: api.URL, ManualOnly: true}
	for _, part := range []string{"1", "2"} {
		blank.Sources = append(blank.Sources, access.Ref{Kind: "paragraph", ID: doc.Ref.ID, Revision: doc.Ref.Revision, Part: part})
	}
	blocked, e := a.PlanChat(blank)
	must(t, e)
	if !reflect.DeepEqual(blocked.Blocked, []int{1}) || !reflect.DeepEqual(blocked.Reasons, []string{"empty"}) || blocked.Request.Token != "" || len(blocked.Parts) != 0 {
		t.Errorf("blank selection received payload: %+v", blocked)
	}
	answerOnly.Store(true)
	for idx, q := range []string{"别在新画布画出任职图", "在新画布别画任职图", "在新画布画任职图可以吗", "画布如何创建？", "不要删除画布", "甲公司怎么样", "这张图怎么移动"} {

		p, e := a.PlanChat(workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: fmt.Sprint("answer", idx), Question: q, Scope: "private", Model: "fixture", BaseURL: api.URL})
		must(t, e)
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if ans.Canvas || ans.Batch != nil {
			t.Fatal(q, ans)
		}
	}
	answerOnly.Store(false)
	ask := func(task, q string) ChatPreview {
		cat, e := a.AccessCatalog()
		must(t, e)
		p, e := a.PlanChat(workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: task, Question: q, Sources: blank.Sources[:1], Scope: "private", Model: "fixture", BaseURL: api.URL})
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
	for i, verb := range []string{"画", "画出"} {
		proposal := ask(fmt.Sprint("employment", i), "在新画布"+verb+"任职图，甲公司下设研发办公室，我叫林夏，在此任职。")
		if proposal.Command.Action != "create" || len(proposal.Command.Put) != 4 || proposal.Command.Put[3].Label != "林夏" {
			t.Fatal(proposal)
		}
		s.DiscardChatCanvas(proposal.Approval.Token)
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
	assertEmpty := func() {
		var n int
		must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM canvas)+(SELECT count(*) FROM canvas_element)+(SELECT count(*) FROM canvas_history)+(SELECT count(*) FROM agent_chat_heading)+(SELECT count(*) FROM agent_chat_board)+(SELECT count(*) FROM canvas_op)`).Scan(&n))
		if n != 0 {
			t.Fatal("unexpected partial board", n)
		}
	}
	assertEmpty()
	if pending, err := s.ChatCanvasReceipt("new"); err != nil || pending != nil {
		t.Fatal("pending task has receipt", pending, err)
	}
	for _, table := range []string{"canvas_element", "canvas_op"} {
		_, e = s.db.Exec("CREATE TEMP TRIGGER fail_chat BEFORE INSERT ON " + table + " BEGIN SELECT RAISE(ABORT,'chat interruption'); END")
		must(t, e)
		if _, e = s.ConfirmChatCanvas(first.Approval); e == nil || !strings.Contains(e.Error(), "chat interruption") {
			t.Fatal("missed fault", e)
		}
		assertEmpty()
		_, e = s.db.Exec("DROP TRIGGER fail_chat")
		must(t, e)
	}
	receipt, e := s.ConfirmChatCanvas(first.Approval)
	must(t, e)
	if receipt.Focus == "" || len(first.Sources) != 1 {
		t.Fatal("missing provenance")
	}
	// The first response was lost. A new service instance must reconcile
	// the task before minting another ID or an approval.
	reopened, e := New(t.Context(), s.db, root)
	must(t, e)
	recovered, e := reopened.PreviewChatCanvas("new", "")
	must(t, e)
	if recovered.Approval.Token != "" || recovered.Command.CanvasID != "" {
		t.Fatal("committed task reissued as new board", recovered.Command.CanvasID)
	}
	checkRecovery := func(task, state string, commit, head int64, ids int) {
		t.Helper()
		r, e := s.ChatCanvasReceipt(task)
		must(t, e)
		if r == nil || r.CanvasID != receipt.CanvasID || r.State != state || r.CommittedRevision != commit || r.Revision != head || len(r.FocusIDs) != ids {
			t.Fatal("receipt mismatch", r)
		}
		v, e := s.PreviewChatCanvas(task, "")
		must(t, e)
		if !reflect.DeepEqual(r, v.Receipt) || v.Approval.Token != "" || v.Command.CanvasID != "" {
			t.Fatal(v)
		}
	}
	if recovered.Receipt == nil || recovered.Receipt.CanvasID != receipt.CanvasID || !slices.Contains(recovered.Receipt.FocusIDs, receipt.Focus) {
		t.Fatal("lost receipt", recovered)
	}
	checkRecovery("new", "committed", 1, 1, 4)
	wrong := first.Approval
	wrong.Token += "other"
	if _, err := s.ConfirmChatCanvas(wrong); err == nil {
		t.Fatal("substituted token accepted")
	}
	replayed, e := reopened.ConfirmChatCanvas(first.Approval)
	must(t, e)
	if replayed != receipt {
		t.Fatal("duplicate approval")
	}
	var n int
	must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM canvas)=1 AND (SELECT count(*) FROM canvas_element)=4 AND (SELECT count(*) FROM canvas_history)=1 AND (SELECT count(*) FROM agent_chat_heading)=1 AND (SELECT count(*) FROM agent_chat_board)=1 AND (SELECT count(*) FROM canvas_op)=1`).Scan(&n))
	if n != 1 {
		t.Fatal("duplicate creation")
	}
	read := func() Board { b, e := s.Get(receipt.CanvasID); must(t, e); return b }
	focus := func(task string, rev int64, want ...Element) {
		t.Helper()
		ids, err := s.ChatCanvasFocus(task, receipt.CanvasID, rev)
		must(t, err)
		expected := []string{}
		for _, item := range want {
			expected = append(expected, item.ID)
		}
		slices.Sort(expected)
		if !slices.Equal(ids, expected) {
			t.Fatalf("v%d focus got %v want %v", rev, ids, expected)
		}
	}
	blockedFocus := func(task string, rev int64) {
		t.Helper()
		if ids, err := s.ChatCanvasFocus(task, receipt.CanvasID, rev); err == nil || len(ids) != 0 {
			t.Fatalf("unexpected focus %v at %d", ids, rev)
		}
	}
	before := read()
	focus("new", 1, before.Elements...)
	if before.Canvas.Title != "甲公司概览" || before.Elements[0].Kind != "text" || before.Elements[0].Label != "甲公司概览" {
		t.Fatal(before)
	}
	edit := ask("modify", "把刚才那张图里的研发办公室移到左侧，加一条到甲项目的连线，再把标题改成研发进展")
	if edit.Command.CanvasID != receipt.CanvasID || edit.Command.Title != "" || len(edit.Before) != 2 || len(edit.Command.Put) != 3 || !reflect.DeepEqual(before, read()) {
		t.Fatal("wrong impact", edit)
	}
	_, e = s.ConfirmChatCanvas(edit.Approval)
	must(t, e)
	after := read()
	checkRecovery("new", "changed", 1, 2, 0)
	expected := append([]Element(nil), before.Elements...)
	expected[0].Label = "研发进展"
	left, moved, right := before.Elements[1].Bounds, after.Elements[2].Bounds, before.Elements[3].Bounds
	if moved.X >= before.Elements[2].Bounds.X || moved.X < left.X+left.W+16 || moved.X+moved.W >= right.X {
		t.Fatal("movement obscured another node", left, moved, right)
	}
	expected[2].Bounds.X = moved.X
	if edit.Command.Put[1].Bounds != moved {
		t.Fatal("preview differs from committed geometry")
	}
	link := after.Elements[4].Edge
	if link == nil || link.From.X != moved.X+moved.W || link.To.X != right.X || link.From.Y != link.To.Y {
		t.Fatal("line crosses text", link)
	}
	if after.Canvas.Title != before.Canvas.Title || len(after.Elements) != 5 || !reflect.DeepEqual(after.Elements[:4], expected) || after.Elements[4].Edge == nil || after.Elements[4].Edge.From.NodeID != expected[2].ID || after.Elements[4].Edge.To.NodeID != expected[3].ID {
		t.Fatal("unexpected element edits", after)
	}
	focus("modify", 2, after.Elements[0], after.Elements[2], after.Elements[3], after.Elements[4])
	blockedFocus("new", 1)
	blockedFocus("new", 2)
	remove := ask("remove", "删掉刚才新增的线，保留其他内容")
	if len(remove.Command.Remove) != 1 || remove.Command.Remove[0] != after.Elements[4].ID || len(remove.Command.Put) != 0 || !reflect.DeepEqual(after, read()) {
		t.Fatal("wrong edge")
	}
	last, e := s.ConfirmChatCanvas(remove.Approval)
	must(t, e)
	state, e := s.Get(last.CanvasID)
	must(t, e)
	if state.Canvas.Title != before.Canvas.Title || state.Canvas.Revision != 3 || !reflect.DeepEqual(state.Elements, expected) {
		t.Fatal("incorrect update", state)
	}
	focus("remove", 3, expected[2], expected[3])
	apply(t, s, Command{OpID: "undoLine", CanvasID: last.CanvasID, BaseRevision: 3, Action: "undo"})
	checkRecovery("remove", "undone", 3, 4, 3)
	focus("remove", 4, after.Elements[2], after.Elements[3], after.Elements[4])
	blockedFocus("remove", 3)
	apply(t, s, Command{OpID: "redoLine", CanvasID: last.CanvasID, BaseRevision: 4, Action: "redo"})
	checkRecovery("remove", "committed", 3, 5, 2)
	focus("remove", 5, expected[2], expected[3])
	if again, err := s.ConfirmChatCanvas(remove.Approval); err != nil || again != last {
		t.Fatal("replayed stale write", again, err)
	}
	blockedFocus("remove", 3)
	// Revoking a source at an otherwise valid revision must invalidate
	// framing, even if the previous write can still be reconciled.
	cat, e = a.AccessCatalog()
	must(t, e)
	grant := cat.Draft.Bindings
	cat.Draft.Bindings = nil
	v, e = a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	blockedFocus("remove", 5)
	denyReceipt := func() {
		t.Helper()
		if r, err := s.ChatCanvasReceipt("remove"); err == nil || r != nil {
			t.Fatal("revoked metadata", r, err)
		}
		if v, err := s.PreviewChatCanvas("remove", ""); err == nil || v.Receipt != nil || v.Approval.Token != "" {
			t.Fatal("revoked preview", v, err)
		}
	}
	denyReceipt()
	if again, err := s.ConfirmChatCanvas(remove.Approval); err != nil || again != last {
		t.Fatal(again, err)
	}
	if b := read(); b.Canvas.Revision != 5 || !reflect.DeepEqual(b.Elements, expected) {
		t.Fatal(b)
	}
	cat, e = a.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = grant
	v, e = a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	conflict := ask("conflict", "把刚才那张图里的研发办公室移到左侧，加一条到甲项目的连线，再把标题改成研发进展")
	apply(t, s, Command{OpID: "hand", CanvasID: last.CanvasID, Action: "rename", Title: "手动标题", BaseRevision: 5})
	blockedFocus("remove", 6)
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
	denyReceipt()
	blockedFocus("remove", 6)
	again, e := s.ConfirmChatCanvas(remove.Approval)
	must(t, e)
	if again != last {
		t.Fatal("receipt drift")
	}
	b, e := s.Get(last.CanvasID)
	must(t, e)
	if b.Canvas.Title != "手动标题" || !reflect.DeepEqual(b.Elements, expected) || b.Canvas.Revision != 6 {
		t.Fatal(b)
	}
	apply(t, s, Command{OpID: "undo", CanvasID: last.CanvasID, BaseRevision: 6, Action: "undo"})
	b, e = s.Get(last.CanvasID)
	must(t, e)
	if !reflect.DeepEqual(b.Elements, after.Elements) {
		t.Fatal("undo lost edge")
	}
	apply(t, s, Command{OpID: "redo", CanvasID: last.CanvasID, BaseRevision: 7, Action: "redo"})
	b, e = s.Get(last.CanvasID)
	must(t, e)
	if !reflect.DeepEqual(b.Elements, expected) {
		t.Fatal("redo failed")
	}
}

func TestUnboundHeadingNeverGuesses(t *testing.T) {
	original := scene{"a": {ID: "a", Kind: "text", Label: "合成标题"}, "b": {ID: "b", Kind: "text", Label: "合成标题"}}
	for _, id := range []string{"", "deleted"} {
		c := Command{Action: "edit"}
		_, e := drawChanges(&c, original, []workspace.DrawingChange{{Action: "heading", Label: "新标题"}}, "", id)
		if e == nil || e.Error() != "clarification_required" || len(c.Put) > 0 {
			t.Fatal("unbound heading", e, c)
		}
	}
}

func TestHorizontalClearance(t *testing.T) {
	for _, right := range []bool{true, false} {
		moving := Element{ID: "middle", Bounds: Box{260, 0, 210, 92}}
		all := scene{"middle": moving, "left": {ID: "left", Bounds: Box{0, 0, 210, 92}}, "right": {ID: "right", Bounds: Box{520, 0, 210, 92}}}
		dx, ok := horizontalMove(all, moving, right)
		if !ok || right && dx != 25 || !right && dx != -25 {
			t.Fatal(dx, ok)
		}
		if right {
			moving.Bounds.X = 294
		} else {
			moving.Bounds.X = 226
		}
		if _, ok := horizontalMove(all, moving, right); ok {
			t.Fatal("no room for safe movement")
		}
	}
}
