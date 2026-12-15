package canvas

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/workspace"
)

// Replay two Pi turns, with no manual sources, project or documents.
func TestRosterLookupCanvas(t *testing.T) {
	testRosterCanvas(t, false, "")
}
func TestRosterTemplate(t *testing.T) {
	runRosterCanvas(t, false, "", true)
}
func TestDocumentMemoryCanvas(t *testing.T) {
	testRosterCanvas(t, true, "")
}

func TestUnsupportedRosterChanges(t *testing.T) {
	for name, change := range map[string]string{
		"combined": `{"action":"line","label":"林甲","value":"吴乙"},{"action":"note","label":"林甲向吴乙汇报"}`,
		"line":     `{"action":"line","label":"林甲","value":"吴乙"}`,
		"note":     `{"action":"note","label":"林甲向吴乙汇报"}`,
		"parent":   `{"action":"node","label":"林甲","parent":"吴乙"}`,
	} {
		t.Run(name, func(t *testing.T) { t.Parallel(); testRosterCanvas(t, false, change) })
	}
}
func TestRosterFieldSubstitution(t *testing.T) {
	for _, field := range []string{"title", "heading", "text", "node", "group", "rename", "negated"} {
		t.Run(field, func(t *testing.T) { t.Parallel(); testRosterCanvas(t, false, field) })
	}
}

func testRosterCanvas(t *testing.T, withMemory bool, unsupported string) {
	runRosterCanvas(t, withMemory, unsupported, false)
}

func runRosterCanvas(t *testing.T, withMemory bool, unsupported string, template bool) {
	root := t.TempDir()
	s := open(t, root)
	w := workspace.New(t.Context(), s.db)
	org, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "合成农场", Aliases: []workspace.Alias{{Text: "青禾"}}})
	must(t, e)
	var other workspace.Entity
	if template {
		// The first successful confirmation has exactly one authorized match.
		other, e = w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "合成农场分社", Aliases: []workspace.Alias{{Text: "青禾"}}})
		must(t, e)
	}
	refs := []workspace.Ref{org.Ref}
	for _, name := range []string{"林甲", "吴乙"} {
		p, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: name, Affiliations: []workspace.Affiliation{{OrganizationID: org.Ref.ID, IsCurrent: true, Title: "园艺", Note: "NEVER_NOTE"}}})
		must(t, e)
		refs = append(refs, p.Ref)
	}
	expected := 6
	var paragraph access.Ref
	if withMemory {
		d, e := w.SaveDocument(workspace.DocumentDraft{Title: "合成资料", Markdown: "青禾授权段落"})
		must(t, e)
		refs = append(refs, d.Ref)
		expected++
		paragraph = access.Ref{Kind: "paragraph", ID: d.Ref.ID, Revision: d.Ref.Revision, Part: "1"}
	}
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, e)
	defer bridge.Close()
	a, e := workspace.NewAgent(w, root, func() *pi.Bridge { return bridge })
	must(t, e)
	follow := make(chan string, 1)
	var calls atomic.Int32
	var seed atomic.Bool
	var probe atomic.Bool
	regression := !withMemory && unsupported == ""
	const invented = `{"item":{"canvas":{"target":"new","title":"青禾的组织架构","changes":[{"action":"heading","label":"Overview"},{"action":"node","label":"青禾"},{"action":"line","label":"from label","value":"to label"}]}}}`
	const falseSuccess = "青禾的组织架构已成功绘制。"
	api := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []json.RawMessage }
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 && len(req.Messages) != 4 && len(req.Messages) != 6 {
			t.Error("unexpected Pi envelope")
			out.WriteHeader(400)
			return
		}
		input := string(req.Messages[1])
		if strings.Contains(input, "NEVER_NOTE") {
			t.Error("role note disclosed")
		}
		delta := map[string]any{"role": "assistant", "content": "请核对"}
		finish := "stop"
		if regression {
			delta["content"] = falseSuccess
			if len(req.Messages) > 2 && calls.Load() <= 2 {
				t.Error("unexpected continuation after terminal action")
			}
		}
		if regression && (probe.Load() && len(req.Messages) == 2 || !probe.Load() && calls.Load() == 1 && len(req.Messages) == 4) {
			// Replay an unsourced drawing, then the same action after
			// a legal lookup if the runtime asks for a continuation.
			finish = "tool_calls"
			delta["tool_calls"] = []any{map[string]any{"index": 0, "id": "premature", "type": "function", "function": map[string]string{"name": "codesk_stage", "arguments": invented}}}
		} else if len(req.Messages) == 2 && !seed.Load() {
			item := `{"item":{"lookup":{"purpose":"private","scope":"workspace","query":"青禾","kinds":["organization","affiliation"]}}}`
			switch calls.Add(1) {
			case 1:
				if withMemory {
					item = `{"item":{"lookup":{"purpose":"private","scope":"workspace","query":"青禾","history":"合成原话","kinds":["organization","affiliation","paragraph"]}}}`
				}
				if strings.Contains(input, "合成农场") {
					t.Error("implicit context")
				}
			case 2:
				if withMemory && (!strings.Contains(input, "青禾授权段落") || !strings.Contains(input, "合成原话")) {
					t.Error("missing document or memory")
				}
				for _, want := range []string{"合成农场", "林甲", "吴乙", "园艺", "组织见来源"} {
					if !strings.Contains(input, want) {
						t.Error("missing", want)
					}
				}
				item = `{"item":{"organizationSource":1,"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"合成农场"},{"action":"node","label":"林甲","parent":"合成农场"},{"action":"node","label":"吴乙","parent":"合成农场"}]}}}`
				switch unsupported {
				case "title":
					item = strings.Replace(item, `"title":"组织图"`, `"title":"全员向总经理汇报"`, 1)
				case "heading":
					item = strings.Replace(item, `"label":"组织图"`, `"label":"林甲向总经理汇报"`, 1)
				case "group":
					item = strings.Replace(item, `"label":"合成农场"`, `"label":"全员向总经理汇报"`, 1)
				case "node":
					item = strings.Replace(item, `"label":"林甲"`, `"label":"全员向总经理汇报"`, 1)
				case "negated":
					item = strings.Replace(item, "]}}}", `,{"action":"note","label":"林甲向吴乙汇报"}]}}}`, 1)
				case "rename":
					item = strings.Replace(item, "]}}}", `,{"action":"rename","label":"林甲","value":"全员向总经理汇报"}]}}}`, 1)
				case "text":
					item = strings.Replace(item, "]}}}", `,{"action":"text","label":"全员向总经理汇报"}]}}}`, 1)
				case "":
				default:
					item = strings.Replace(item, "]}}}", ","+unsupported+"]}}}", 1)
				}
			default:
				select {
				case item = <-follow:
				default:
					t.Error("duplicate dispatch")
				}
			}
			if !regression {
				delete(delta, "content")
			}
			finish = "tool_calls"
			tool := "codesk_stage"
			if template && calls.Load() <= 2 {
				if calls.Load() == 1 {
					tool = "codesk_lookup"
					item = `{"purpose":"private","scope":"workspace","query":"青禾","kinds":["organization","affiliation"]}`
				} else {
					item = `{"item":{"organizationSource":1,"roster":true}}`
				}
			}
			batch := []any{map[string]any{"index": 0, "id": "roster", "type": "function", "function": map[string]string{"name": tool, "arguments": item}}}
			if template && calls.Load() == 1 {
				batch = []any{
					map[string]any{"index": 0, "id": "filter", "type": "function", "function": map[string]string{"name": "codesk_search", "arguments": `{"query":"青禾"}`}},
					map[string]any{"index": 1, "id": "lookup", "type": "function", "function": map[string]string{"name": tool, "arguments": item}},
				}
				batch = append(batch, map[string]any{"index": 2, "id": "later", "type": "function", "function": map[string]string{"name": "codesk_stage", "arguments": invented}})
			}
			delta["tool_calls"] = batch
		}
		data, e := json.Marshal(delta)
		if e != nil {
			t.Error(e)
			return
		}
		out.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(out, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"%s\"}],\"usage\":{\"prompt_tokens\":900,\"completion_tokens\":120,\"total_tokens\":1020}}\n\ndata: [DONE]\n\n", data, finish)
	}))
	defer api.Close()
	_, e = a.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "fixture", APIKey: "fixture-key"})
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	for _, ref := range refs {
		cat.Draft.Bindings = append(cat.Draft.Bindings, workspace.AccessBinding{Ref: access.Ref{Kind: ref.Kind, ID: ref.ID, Revision: ref.Revision}, AI: "models", Models: []string{cat.Channel}})
	}
	v, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	cat, e = a.AccessCatalog()
	must(t, e)
	q := workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: "find", Question: "在画布上画出青禾的组织架构", Scope: "private", Model: "fixture", BaseURL: api.URL}
	if unsupported == "negated" {
		q.Question += "。没有上下级证据，请勿写“林甲向吴乙汇报”。"
	} else if unsupported != "" {
		q.Question += "。不要写“全员向总经理汇报”。"
	}
	if withMemory {
		seed.Store(true)
		q.IncludeHistory = true
		prior := q
		prior.Task, prior.Question = "seed", "合成原话"
		p, e := a.PlanChat(prior)
		must(t, e)
		must(t, a.AppendChatMessage(q.SessionID, workspace.ChatMessage{ID: "mseed", Sender: "user", Text: prior.Question, Task: prior.Task}))
		p.Request.Confirmed = true
		_, e = a.Chat(p.Request)
		must(t, e)
		seed.Store(false)
	}
	if regression {
		probe.Store(true)
		bad := q
		bad.Task = "invented"
		p, e := a.PlanChat(bad)
		must(t, e)
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if ans.Canvas || ans.Lookup || ans.Text == falseSuccess || ans.ReviewNote == "" {
			t.Errorf("premature drawing: %+v", ans)
		}
		if v, err := s.PreviewChatCanvas(bad.Task, ""); err == nil || v.Approval.Token != "" {
			t.Fatal("invented endpoints got ticket")
		}
		probe.Store(false)
	}
	send := func() workspace.ChatPlan {
		p, e := a.PlanChat(q)
		must(t, e)
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if regression && ans.Text == falseSuccess {
			t.Error("model supplied a completion receipt")
		}
		if unsupported != "" && q.LookupOf != "" {
			if ans.Canvas || ans.RetryReview || ans.Batch != nil || ans.ReviewNote == "" {
				t.Errorf("unsupported drawing not clarified: %+v", ans)
			}
			return p
		}
		if regression && ans.Canvas {
			must(t, a.AppendChatMessage(q.SessionID, workspace.ChatMessage{ID: "preview", Sender: "assistant", Task: q.Task, Text: ans.Text, StatusNote: ans.ReviewNote}))
		}
		if ans.Lookup != (q.LookupOf == "") || ans.Canvas != (q.LookupOf != "") || ans.Batch != nil {
			t.Fatal(ans)
		}
		return p
	}
	send()
	q.Task, q.LookupOf = "draw", q.Task
	p := send()
	view, e := s.PreviewChatCanvas(q.Task, "")
	if unsupported != "" {
		if e == nil || view.Approval.Token != "" {
			t.Error("unsupported drawing received approval")
		}
		boards, err := s.List()
		must(t, err)
		if len(boards) != 0 {
			t.Fatal(boards)
		}
		return
	}
	must(t, e)
	if len(view.Sources) != expected || !reflect.DeepEqual(view.Sources, p.Request.Sources) || len(view.Command.Put) != 4 {
		t.Fatal(view)
	}
	s.DiscardChatCanvas(view.Approval.Token)
	if regression {
		history, err := a.GetChatHistory()
		must(t, err)
		if len(history.Messages) != 1 || history.Messages[0].Text == falseSuccess || !strings.Contains(history.Messages[0].StatusNote, "尚未生效") {
			t.Fatal(history)
		}
		if _, err = s.ConfirmChatCanvas(view.Approval); err == nil {
			t.Fatal("cancelled ticket committed")
		}
	}
	// Simulate an existing pending proposal written before source validation.
	var original string
	must(t, s.db.QueryRow("SELECT drawing FROM agent_chat_review WHERE task=?", q.Task).Scan(&original))
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=json_remove(drawing,'$.checked') WHERE task=?", q.Task)
	must(t, e)
	if _, e = s.PreviewChatCanvas(q.Task, ""); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("unverified legacy proposal", e)
	}
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=? WHERE task=?", original, q.Task)
	must(t, e)
	pending, e := s.PreviewChatCanvas(q.Task, "")
	must(t, e)
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=json_set(drawing,'$.title','无依据的主张') WHERE task=?", q.Task)
	must(t, e)
	if _, e = s.ConfirmChatCanvas(pending.Approval); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("changed proposal committed", e)
	}
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=json_set(json_remove(?, '$.proof'),'$.checked',json('true'),'$.title','虚构的汇报关系') WHERE task=?", original, q.Task)
	must(t, e)
	if _, e = s.PreviewChatCanvas(q.Task, ""); !errors.Is(e, access.ErrRestricted) {
		t.Error("old checked proposal received approval", e)
	}
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=? WHERE task=?", original, q.Task)
	must(t, e)
	boards, e := s.List()
	must(t, e)
	if len(boards) != 0 {
		t.Fatal("premature write")
	}
	view, e = s.PreviewChatCanvas(q.Task, "")
	must(t, e)
	receipt, e := s.ConfirmChatCanvas(view.Approval)
	must(t, e)
	board, e := s.Get(receipt.CanvasID)
	must(t, e)
	group := view.Command.Put[1].ID
	if len(board.Elements) != 4 || group == "" {
		t.Fatal(board)
	}
	members := 0
	for _, x := range board.Elements {
		if x.Kind == "edge" {
			t.Fatal("invented reporting line")
		}
		if x.ParentID == group && x.Kind == "shape" && (x.Label == "林甲" || x.Label == "吴乙") {
			if x.Role != "园艺" {
				t.Fatalf("missing sourced role: %+v", x)
			}
			members++
		}
	}
	if members != 2 || calls.Load() != 2 {
		t.Fatal(board)
	}

	if template {
		testRosterSelection(t, s, w, a, q, other.Ref, refs, follow)
	}
	if !withMemory && !template {
		q.LookupOf = ""
		board = testRosterContinuation(t, s, w, a, q, org.Ref, board, group, follow)
		testRosterEdits(t, s, a, q, board, follow)
		testDirectedCanvas(t, s, w, a, q, org.Ref, follow)
		testBoardChooser(t, s, a, q, board.Canvas.ID, follow)
	}
	if withMemory {
		if len(p.Context) != 1 || p.Context[0].ID != "mseed" || !slices.Contains(view.Sources, paragraph) {
			t.Fatal(p.Context)
		}
		check := func() error {
			return s.transaction(func(tx *sql.Tx) error { return s.checkBoard(tx, receipt.CanvasID, receipt.Revision) })
		}
		must(t, check())
		must(t, a.SetChatMemory("mseed", cat.Channel, "forget"))
		if err := check(); !errors.Is(err, access.ErrRestricted) {
			t.Errorf("forgotten memory reused: %v", err)
		}
		_, e = a.ClearChatHistory(h.SessionID)
		must(t, e)
		if err := check(); !errors.Is(err, access.ErrRestricted) {
			t.Errorf("cleared memory reused: %v", err)
		}
		_, e = s.Get(receipt.CanvasID)
		must(t, e)
	}
}

func testRosterEdits(t *testing.T, s *Service, a *workspace.Agent, q workspace.ChatRequest, board Board, follow chan string) {
	t.Helper()
	send := func(task, question, item string) workspace.ChatAnswer {
		t.Helper()
		q.Task, q.Question = task, question
		cat, e := a.AccessCatalog()
		must(t, e)
		q.Version = cat.Draft.Version
		p, e := a.PlanChat(q)
		must(t, e)
		if len(p.Request.Sources) != 0 {
			t.Fatal("unexpected new evidence")
		}
		follow <- `{"item":{"canvas":` + item + `}}`
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		return ans
	}
	for i, change := range []string{
		`{"action":"heading","label":"全员向总经理汇报"}`,
		`{"action":"note","label":"林甲向吴乙汇报"}`,
		`{"action":"text","label":"全员向总经理汇报"}`,
		`{"action":"rename","label":"林甲","value":"全员向总经理汇报"}`,
		`{"action":"line","label":"林甲","value":"吴乙"}`,
		`{"action":"node","label":"全员向总经理汇报"}`,
		`{"action":"group","label":"全员向总经理汇报"}`,
	} {
		target := "last"
		if i%2 == 1 {
			target = board.Canvas.Title
		}
		task := fmt.Sprint("edit", i)
		ans := send(task, "移动组织图中的林甲。请勿写“全员向总经理汇报”或“林甲向吴乙汇报”。", `{"target":"`+target+`","changes":[{"action":"left","label":"林甲"},`+change+`]}`)
		if ans.Canvas || ans.RetryReview || ans.ReviewNote == "" {
			t.Errorf("%s not clarified", task)
		}
		if v, e := s.PreviewChatCanvas(task, ""); e == nil || v.Approval.Token != "" {
			t.Errorf("%s received ticket", task)
		}
		now, e := s.Get(board.Canvas.ID)
		must(t, e)
		if !reflect.DeepEqual(now, board) {
			t.Fatal("partial edit", now)
		}
	}
	approve := func(task, question, item string) Board {
		t.Helper()
		if ans := send(task, question, item); !ans.Canvas {
			t.Fatal(task, ans)
		}
		v, e := s.PreviewChatCanvas(task, "")
		must(t, e)
		r, e := s.ConfirmChatCanvas(v.Approval)
		must(t, e)
		b, e := s.Get(r.CanvasID)
		must(t, e)
		return b
	}
	moved := approve("layout", "将林甲移到左边", `{"target":"last","changes":[{"action":"left","label":"林甲"}]}`)
	if moved.Canvas.ID != board.Canvas.ID || moved.Canvas.Revision != board.Canvas.Revision+1 {
		t.Fatal(moved)
	}
	free := approve("free", "新建自由画布草图，放便笺待办", `{"target":"new","title":"草图","changes":[{"action":"heading","label":"草图"},{"action":"note","label":"待办"}]}`)
	if free.Canvas.Title != "草图" || len(free.Elements) != 2 {
		t.Fatal(free)
	}
}

func testDirectedCanvas(t *testing.T, s *Service, w *workspace.Service, a *workspace.Agent, q workspace.ChatRequest, org workspace.Ref, follow chan string) {
	t.Helper()
	target, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "北岸"})
	must(t, e)
	rel, e := w.SaveOrganizationRelation(workspace.OrganizationRelationDraft{Source: org, Target: target.Ref, Forward: "合作社", Reverse: "联营方"})
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	edge := access.Ref{Kind: "relation", ID: rel.ID, Revision: rel.Revision}
	for _, r := range []access.Ref{edge, {Kind: "entity", ID: target.Ref.ID, Revision: target.Ref.Revision}} {
		cat.Draft.Bindings = append(cat.Draft.Bindings, workspace.AccessBinding{Ref: r, AI: "models", Models: []string{cat.Channel}})
	}
	grant, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(grant.Token))
	cat, e = a.AccessCatalog()
	must(t, e)
	q.Version, q.Task, q.Question = cat.Draft.Version, "lookup-edge", "画出北岸合作关系"
	for _, item := range []string{
		`{"item":{"lookup":{"purpose":"private","scope":"workspace","query":"北岸","kinds":["organization","relation"]}}}`,
		`{"item":{"canvas":{"target":"new","title":"关系图","changes":[{"action":"heading","label":"关系图"},{"action":"node","label":"合成农场"},{"action":"node","label":"北岸"},{"action":"line","label":"合成农场","value":"北岸"}]}}}`,
	} {
		plan, e := a.PlanChat(q)
		must(t, e)
		follow <- item
		plan.Request.Confirmed = true
		ans, e := a.Chat(plan.Request)
		must(t, e)
		if q.LookupOf == "" {
			if !ans.Lookup {
				t.Fatal(ans)
			}
			q.Task, q.LookupOf = "draw-edge", q.Task
		} else if !ans.Canvas || !slices.Contains(plan.Request.Sources, edge) {
			t.Fatal(ans, plan.Request.Sources)
		}
	}
	v, e := s.PreviewChatCanvas(q.Task, "")
	must(t, e)
	if !slices.Contains(v.Sources, edge) {
		t.Fatal(v.Sources)
	}
	receipt, e := s.ConfirmChatCanvas(v.Approval)
	must(t, e)
	b, e := s.Get(receipt.CanvasID)
	must(t, e)
	if len(b.Elements) != 4 || b.Elements[1].Label != "合成农场" || b.Elements[2].Label != "北岸" {
		t.Fatal(b)
	}
	line := b.Elements[3].Edge
	if line == nil || line.From.NodeID != b.Elements[1].ID || line.To.NodeID != b.Elements[2].ID {
		t.Fatal("wrong edge", line)
	}
}

// Same display name, different employer. Exercise the actual Pi turns and
// approval boundary for both board selectors and both ends of a connector.
func testRosterContinuation(t *testing.T, s *Service, w *workspace.Service, a *workspace.Agent, q workspace.ChatRequest, org workspace.Ref, board Board, group string, follow chan string) Board {
	t.Helper()
	other, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "合成农场", Aliases: []workspace.Alias{{Text: "白露"}}})
	must(t, e)
	worker, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "邱丙", Affiliations: []workspace.Affiliation{{OrganizationID: other.Ref.ID, Title: "植保", IsCurrent: true}}})
	must(t, e)
	partner, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "南山"})
	must(t, e)
	grant := func(refs ...workspace.Ref) {
		t.Helper()
		cat, e := a.AccessCatalog()
		must(t, e)
		for _, ref := range refs {
			cat.Draft.Bindings = slices.DeleteFunc(cat.Draft.Bindings, func(b workspace.AccessBinding) bool { return b.Ref.ID == ref.ID })
			cat.Draft.Bindings = append(cat.Draft.Bindings, workspace.AccessBinding{Ref: access.Ref{Kind: ref.Kind, ID: ref.ID, Revision: ref.Revision}, AI: "models", Models: []string{cat.Channel}})
		}
		v, e := a.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(v.Token))
	}
	grant(other.Ref, worker.Ref, partner.Ref)
	ask := func(task, target, term, kind, changes string, expected workspace.Ref, allow bool) {
		t.Helper()
		cat, e := a.AccessCatalog()
		must(t, e)
		q.Version, q.Task, q.LookupOf, q.Question = cat.Draft.Version, "lookup-"+task, "", "接着组织图，查一下"+term+"，补画已核实的关系"
		p, e := a.PlanChat(q)
		must(t, e)
		follow <- fmt.Sprintf(`{"item":{"lookup":{"purpose":"private","scope":"workspace","query":%q,"kinds":["organization",%q]}}}`, term, kind)
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if !ans.Lookup {
			t.Fatal(ans)
		}
		q.Task, q.LookupOf = task, q.Task
		p, e = a.PlanChat(q)
		must(t, e)
		want := access.Ref{Kind: expected.Kind, ID: expected.ID, Revision: expected.Revision}
		if want.Kind == "entity" {
			want.Kind, want.Part = "field", "name"
		}
		if !slices.Contains(p.Request.Sources, want) || kind == "affiliation" && !strings.Contains(strings.Join(p.Parts, " "), "邱丙") {
			t.Fatal(task, p.Request.Sources, p.Parts)
		}
		item := fmt.Sprintf(`{"item":{"canvas":{"target":%q,"changes":[%s]}}}`, target, changes)
		if kind == "affiliation" && strings.Contains(changes, `"parent":`) {
			item = strings.Replace(item, `"item":{`, fmt.Sprintf(`"item":{"organizationSource":%d,`, slices.Index(p.Request.Sources, want)+1), 1)
		}
		follow <- item
		p.Request.Confirmed = true
		ans, e = a.Chat(p.Request)
		must(t, e)
		v, err := s.PreviewChatCanvas(task, "")
		if !allow {
			if ans.Canvas || ans.RetryReview || ans.ReviewNote == "" || err == nil || v.Approval.Token != "" {
				t.Errorf("%s: unverified endpoint got proposal=%v ticket=%v", task, ans.Canvas, v.Approval.Token != "")
			}
			b, e := s.Get(board.Canvas.ID)
			must(t, e)
			if !reflect.DeepEqual(board, b) {
				t.Fatal("partial write", task)
			}
			return
		}
		must(t, err)
		if task == "named-member" {
			checkChoices(t, s, task, v, board.Canvas.ID, "empty")
			v, e = s.PreviewChatCanvas(task, board.Canvas.ID)
			must(t, e)
		}
		if !ans.Canvas || v.Approval.CanvasID != board.Canvas.ID {
			t.Fatal(task, ans, v)
		}
		r, e := s.ConfirmChatCanvas(v.Approval)
		must(t, e)
		if r.Revision != board.Canvas.Revision+1 {
			t.Fatal(r)
		}
		board, e = s.Get(r.CanvasID)
		must(t, e)
	}
	const add = `{"action":"node","label":"邱丙","parent":"合成农场"}`
	ask("other-last", "last", "白露", "affiliation", add, other.Ref, false)
	ask("other-named", board.Canvas.Title, "白露", "affiliation", add, other.Ref, false)
	relation := func(from, to workspace.Ref, label string) workspace.Ref {
		r, e := w.SaveOrganizationRelation(workspace.OrganizationRelationDraft{Source: from, Target: to, Forward: label, Reverse: "合作方"})
		must(t, e)
		return workspace.Ref{Kind: "relation", ID: r.ID, Revision: r.Revision}
	}
	from := relation(other.Ref, partner.Ref, "联营")
	to := relation(partner.Ref, other.Ref, "协作")
	grant(from, to)
	const forward = `{"action":"node","label":"南山"},{"action":"line","label":"合成农场","value":"南山"}`
	const reverse = `{"action":"node","label":"南山"},{"action":"line","label":"南山","value":"合成农场"}`
	ask("other-from", "last", "白露", "relation", forward, from, false)
	ask("other-to", board.Canvas.Title, "白露", "relation", reverse, to, false)
	worker.Affiliations = []workspace.Affiliation{{OrganizationID: org.ID, Title: "育种", IsCurrent: true}}
	worker, e = w.SaveEntity(worker.EntityDraft)
	must(t, e)
	grant(worker.Ref)
	// Old receipts and a mismatched name version cannot prove the binding.
	var original string
	must(t, s.db.QueryRow("SELECT drawing FROM agent_chat_review WHERE task='draw'").Scan(&original))
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=json_remove(?, '$.bindings') WHERE task='draw'", original)
	must(t, e)
	ask("legacy", "last", "青禾", "affiliation", add, org, false)
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=json_set(?, '$.bindings[1].source.revision',?) WHERE task='draw'", original, org.Revision+1)
	must(t, e)
	ask("wrong-version", "last", "青禾", "affiliation", add, org, false)
	_, e = s.db.Exec("UPDATE agent_chat_review SET drawing=? WHERE task='draw'", original)
	must(t, e)
	ask("same-member", "last", "青禾", "affiliation", add, org, true)
	if !slices.ContainsFunc(board.Elements, func(x Element) bool { return x.Label == "邱丙" && x.ParentID == group }) {
		t.Fatal("missing original group", board)
	}
	// Removal must not allow a manual replacement to inherit the receipt.
	member := board.Elements[slices.IndexFunc(board.Elements, func(x Element) bool { return x.Label == "邱丙" })]
	rev, e := s.Apply(Command{CanvasID: board.Canvas.ID, BaseRevision: board.Canvas.Revision, OpID: "remove-member", Action: "edit", Remove: []string{member.ID}})
	must(t, e)
	if _, e = s.Apply(Command{CanvasID: board.Canvas.ID, BaseRevision: rev, OpID: "recycle-member", Action: "edit", Put: []Element{member}}); e == nil {
		t.Fatal("recycled source identity")
	}
	_, e = s.Apply(Command{CanvasID: board.Canvas.ID, BaseRevision: rev, OpID: "restore-member", Action: "undo"})
	must(t, e)
	board, e = s.Get(board.Canvas.ID)
	must(t, e)
	if !slices.ContainsFunc(board.Elements, func(x Element) bool { return x.ID == member.ID && x.ParentID == group }) {
		t.Fatal("lost member after undo")
	}
	apply(t, s, Command{CanvasID: "empty", OpID: "extra", Action: "create", Title: board.Canvas.Title})
	// Re-add the removed employee through the chooser and verify that the
	// next sourced move resolves the new native ID from the selected receipt.
	apply(t, s, Command{CanvasID: board.Canvas.ID, BaseRevision: board.Canvas.Revision, OpID: "redo-member", Action: "redo"})
	board, e = s.Get(board.Canvas.ID)
	must(t, e)
	if slices.ContainsFunc(board.Elements, func(x Element) bool { return x.Label == "邱丙" }) {
		t.Fatal(board)
	}
	ask("named-member", board.Canvas.Title, "青禾", "affiliation", add, org, true)
	if !slices.ContainsFunc(board.Elements, func(x Element) bool { return x.Label == "邱丙" && x.ID != member.ID && x.ParentID == group }) {
		t.Fatal(board)
	}
	ask("selected-binding", "last", "青禾", "affiliation", `{"action":"left","label":"邱丙"}`, org, true)
	apply(t, s, Command{CanvasID: "empty", OpID: "hide-extra", Action: "rename", BaseRevision: 1, Title: "空白"})
	same := relation(org, partner.Ref, "共建")
	grant(same)
	ask("same-line", board.Canvas.Title, "青禾", "relation", forward, same, true)
	if !slices.ContainsFunc(board.Elements, func(x Element) bool { return x.Edge != nil && x.Edge.From.NodeID == group }) {
		t.Fatal("missing original endpoint", board)
	}
	return board
}

func checkChoices(t *testing.T, s *Service, task string, v ChatPreview, id, empty string) {
	t.Helper()
	if v.Approval.Token != "" || len(v.Choices) != 2 || !slices.ContainsFunc(v.Choices, func(c Summary) bool { return c.ID == id }) || !slices.ContainsFunc(v.Choices, func(c Summary) bool { return c.ID == empty }) {
		t.Fatal("missing chooser", v)
	}
	for _, wrong := range []string{empty, "unknown"} {
		if preview, err := s.PreviewChatCanvas(task, wrong); err == nil || preview.Approval.Token != "" {
			t.Fatal("wrong board", preview)
		}
	}
	b, e := s.Get(empty)
	must(t, e)
	if len(b.Elements) != 0 {
		t.Fatal(b)
	}
}

func testBoardChooser(t *testing.T, s *Service, a *workspace.Agent, q workspace.ChatRequest, id string, follow chan string) {
	t.Helper()
	apply(t, s, Command{CanvasID: "blank", Action: "create", Title: "组织图", OpID: "blank-board"})
	preview := func(task string) ChatPreview {
		t.Helper()
		cat, e := a.AccessCatalog()
		must(t, e)
		q.Version, q.Task, q.Question = cat.Draft.Version, task, "把组织图中的林甲往左移"
		p, e := a.PlanChat(q)
		must(t, e)
		follow <- `{"item":{"canvas":{"target":"组织图","changes":[{"action":"left","label":"林甲"}]}}}`
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if !ans.Canvas {
			t.Fatal(ans.ReviewNote)
		}
		v, e := s.PreviewChatCanvas(task, "")
		must(t, e)
		return v
	}
	ask := func(task string) ChatPreview {
		t.Helper()
		checkChoices(t, s, task, preview(task), id, "blank")
		selected, e := s.PreviewChatCanvas(task, id)
		must(t, e)
		if selected.Approval.Token == "" || selected.Approval.CanvasID != id || len(selected.Choices) != 0 {
			t.Fatal(selected)
		}
		return selected
	}
	before, e := s.Get(id)
	must(t, e)
	move := ask("move-one")
	apply(t, s, Command{CanvasID: "blank", Action: "rename", Title: "空白", BaseRevision: 1, OpID: "unrelated"})
	receipt, e := s.ConfirmChatCanvas(move.Approval)
	must(t, e)
	if receipt.CanvasID != id || receipt.Revision != before.Canvas.Revision+1 {
		t.Fatal(receipt)
	}
	apply(t, s, Command{CanvasID: "blank", Action: "rename", Title: "组织图", BaseRevision: 2, OpID: "restore-blank"})
	stale := ask("stale-choice")
	apply(t, s, Command{CanvasID: id, Action: "rename", Title: "改名", BaseRevision: receipt.Revision, OpID: "changed"})
	apply(t, s, Command{CanvasID: id, Action: "rename", Title: "组织图", BaseRevision: receipt.Revision + 1, OpID: "restored"})
	if _, e = s.ConfirmChatCanvas(stale.Approval); e == nil {
		t.Fatal("stale commit")
	}
	if v, err := s.PreviewChatCanvas("stale-choice", id); err == nil || v.Approval.Token != "" {
		t.Fatal("stale selection")
	}
	revoked := ask("revoke-choice")
	cat, e := a.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = nil
	grant, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(grant.Token))
	if _, e = s.ConfirmChatCanvas(revoked.Approval); e == nil {
		t.Fatal("commit after revocation")
	}
	for _, target := range []string{"", id} {
		v, err := s.PreviewChatCanvas("revoke-choice", target)
		if v.Approval.Token != "" || slices.ContainsFunc(v.Choices, func(c Summary) bool { return c.ID == id }) || target != "" && err == nil {
			t.Fatal("restricted choice", v)
		}
	}
	// A fresh task uses the new access version. The denied board must
	// disappear even though its title still matches both visible boards.
	apply(t, s, Command{CanvasID: "visible", Action: "create", Title: "组织图", OpID: "visible-board"})
	checkChoices(t, s, "filtered", preview("filtered"), "visible", "blank")
	if v, err := s.PreviewChatCanvas("filtered", id); err == nil || v.Approval.Token != "" {
		t.Fatal("hidden board selected", v)
	}
	after, e := s.Get(id)
	must(t, e)
	if after.Canvas.Revision != receipt.Revision+2 {
		t.Fatal("unexpected write", after)
	}
}

func testRosterSelection(t *testing.T, s *Service, w *workspace.Service, a *workspace.Agent, q workspace.ChatRequest, other workspace.Ref, refs []workspace.Ref, follow chan string) {
	t.Helper()
	// Both organizations have staff. The selected group must not inherit
	// the other organization's appointments just because they share a page.
	worker, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "分社成员", Affiliations: []workspace.Affiliation{{OrganizationID: other.ID, Title: "助理", IsCurrent: true}}})
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	for _, ref := range []workspace.Ref{other, worker.Ref} {
		c.Draft.Bindings = append(c.Draft.Bindings, workspace.AccessBinding{Ref: access.Ref{Kind: ref.Kind, ID: ref.ID, Revision: ref.Revision}, AI: "models", Models: []string{c.Channel}})
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	q.Version = c.Draft.Version
	turn := func(task, previous, item string) workspace.ChatAnswer {
		t.Helper()
		q.Task, q.LookupOf = task, previous
		plan, err := a.PlanChat(q)
		must(t, err)
		if task == "resolved" && !strings.Contains(strings.Join(plan.Parts, " "), "分社成员") {
			t.Fatal("missing competing appointment", plan.Parts)
		}
		follow <- `{"item":` + item + `}`
		plan.Request.Confirmed = true
		ans, err := a.Chat(plan.Request)
		must(t, err)
		if len(follow) != 0 || ans.Batch != nil {
			t.Fatal(ans)
		}
		return ans
	}
	const alias = `{"lookup":{"purpose":"private","scope":"workspace","query":"青禾"}}`
	const full = `{"lookup":{"purpose":"private","scope":"workspace","query":"合成农场"}}`
	const draw = `{"roster":true}`
	if !turn("both", "", alias).Lookup || !turn("narrow", "both", full).Lookup {
		t.Fatal("lookup failed")
	}
	if ans := turn("ambiguous", "narrow", draw); ans.Canvas || !strings.Contains(ans.Text, "哪") {
		t.Fatal(ans)
	}
	if view, err := s.PreviewChatCanvas("ambiguous", ""); err == nil || view.Approval.Token != "" {
		t.Fatal("ticket without selection")
	}
	boards, e := s.List()
	must(t, e)
	if len(boards) != 1 || boards[0].Revision != 1 {
		t.Fatal(boards)
	}
	q.Question = "选合成农场，画它的人员图"
	if !turn("selected", "", full).Lookup || !turn("resolved", "selected", `{"roster":true,"organizationSource":1}`).Canvas {
		t.Fatal("user selection failed")
	}
	view, e := s.PreviewChatCanvas("resolved", "")
	must(t, e)
	receipt, e := s.ConfirmChatCanvas(view.Approval)
	must(t, e)
	board, e := s.Get(receipt.CanvasID)
	must(t, e)
	if board.Canvas.ID == boards[0].ID || len(board.Elements) != 4 || view.Command.Put[1].Label != "合成农场" {
		t.Fatal(board)
	}
	group := view.Command.Put[1].ID
	for _, label := range []string{"林甲", "吴乙"} {
		if group == "" || !slices.ContainsFunc(board.Elements, func(x Element) bool { return x.Kind == "shape" && x.Label == label && x.ParentID == group }) {
			t.Fatal(board)
		}
	}

	note := Element{ID: "manual", Kind: "note", Label: "手写说明", Bounds: Box{10, 20, 240, 100}}
	_, e = s.Apply(Command{CanvasID: board.Canvas.ID, BaseRevision: board.Canvas.Revision, OpID: "annotate", Action: "edit", Put: []Element{note}})
	must(t, e)
	before, e := s.Get(board.Canvas.ID)
	must(t, e)
	p, e := w.ResolveEntity(refs[1].ID)
	must(t, e)
	p.Affiliations[0].Title = "主管"
	p, e = w.SaveEntity(p.EntityDraft)
	must(t, e)
	if result, err := s.ChatCanvasReceipt("resolved"); err == nil || result != nil {
		t.Fatal("stale role receipt")
	}
	// The previous board also depended on 吴乙. Regranting 林甲 alone
	// must not authorize a refresh, even though it supplies the new job.
	grant := func(r workspace.Ref, remove string) {
		t.Helper()
		c, err := a.AccessCatalog()
		must(t, err)
		c.Draft.Bindings = slices.DeleteFunc(c.Draft.Bindings, func(b workspace.AccessBinding) bool { return b.Ref.ID == r.ID || b.Ref.ID == remove })
		c.Draft.Bindings = append(c.Draft.Bindings, workspace.AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{c.Channel}})
		v, err := a.PreviewAccess(c.Draft)
		must(t, err)
		must(t, a.ConfirmAccess(v.Token))
		c, err = a.AccessCatalog()
		must(t, err)
		q.Version = c.Draft.Version
	}
	q.Question = "在上一张合成农场的图更新林甲的职务"
	const refresh = `{"organizationSource":1,"canvas":{"target":"last","changes":[{"action":"role","label":"林甲","parent":"合成农场"}]}}`
	grant(p.Ref, refs[2].ID)
	if !turn("partial", "", full).Lookup || turn("denied", "partial", refresh).Canvas {
		t.Fatal("bypassed original source permissions")
	}
	if v, err := s.PreviewChatCanvas("denied", ""); err == nil || v.Approval.Token != "" {
		t.Fatal("ticket with revoked source")
	}
	grant(refs[2], "")
	const employee = `{"lookup":{"purpose":"private","scope":"workspace","query":"林甲"}}`
	for _, tc := range []struct{ id, action string }{
		{"auto", `{"organizationSource":3,"roster":true}`},
		{"manual", `{"organizationSource":3,"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"合成农场"},{"action":"node","label":"林甲","parent":"合成农场"}]}}`},
	} {
		if !turn("employee"+tc.id, "", employee).Lookup {
			t.Fatal("employee lookup")
		}
		task := "partialRoster" + tc.id
		if ans := turn(task, "employee"+tc.id, tc.action); ans.Canvas || ans.ReviewNote == "" {
			t.Errorf("employee endpoint used as complete roster: %s %+v", tc.id, ans)
		}
		if pv, err := s.PreviewChatCanvas(task, ""); err == nil || pv.Approval.Token != "" {
			t.Errorf("employee roster got a ticket: %s", tc.id)
		}
	}
	if !turn("current", "", employee).Lookup {
		t.Fatal("lookup")
	}
	if ans := turn("refresh", "current", strings.Replace(refresh, `"organizationSource":1`, `"organizationSource":3`, 1)); !ans.Canvas {
		t.Fatal(ans)
	}
	view, e = s.PreviewChatCanvas("refresh", "")
	must(t, e)
	if len(view.Before) != 1 || len(view.Command.Put) != 1 || view.Before[0].Role != "园艺" || view.Command.Put[0].Role != "主管" || view.Command.Put[0].ID != view.Before[0].ID || view.Command.Put[0].Label != "林甲" || len(view.Command.Remove) != 0 {
		t.Fatal(view)
	}
	s.DiscardChatCanvas(view.Approval.Token)
	if _, err := s.ConfirmChatCanvas(view.Approval); err == nil {
		t.Fatal("discarded role ticket")
	}
	unchanged, e := s.Get(board.Canvas.ID)
	must(t, e)
	if !reflect.DeepEqual(before, unchanged) {
		t.Fatal("preview changed board")
	}
	view, e = s.PreviewChatCanvas("refresh", "")
	must(t, e)
	receipt, e = s.ConfirmChatCanvas(view.Approval)
	must(t, e)
	after, e := s.Get(receipt.CanvasID)
	must(t, e)
	for i, x := range before.Elements {
		if x.Label == "林甲" {
			before.Elements[i].Role = "主管"
		}
	}
	if after.Canvas.ID != before.Canvas.ID || after.Canvas.Revision != before.Canvas.Revision+1 || !reflect.DeepEqual(before.Elements, after.Elements) {
		t.Fatal(after)
	}
	restored, e := s.ChatCanvasReceipt("refresh")
	must(t, e)
	if restored == nil || restored.CanvasID != board.Canvas.ID {
		t.Fatal(restored)
	}

	repeated, err := s.ConfirmChatCanvas(view.Approval)
	must(t, err)
	if repeated != receipt {
		t.Fatal(repeated)
	}
	_, err = a.ClearChatHistory(q.SessionID)
	must(t, err)
	if data, err := s.ChatCanvasReceipt("refresh"); err == nil || data != nil {
		t.Fatal("forgotten context reused")
	}
}
