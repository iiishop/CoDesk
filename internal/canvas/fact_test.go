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
func testRosterCanvas(t *testing.T, withMemory bool, unsupported string) {
	root := t.TempDir()
	s := open(t, root)
	w := workspace.New(t.Context(), s.db)
	org, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: "合成农场", Aliases: []workspace.Alias{{Text: "青禾"}}})
	must(t, e)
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
	var calls atomic.Int32
	var seed atomic.Bool
	api := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []json.RawMessage }
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 && len(req.Messages) != 4 {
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
		if len(req.Messages) == 2 && !seed.Load() {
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
				item = `{"item":{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"合成农场"},{"action":"node","label":"林甲","parent":"合成农场"},{"action":"node","label":"吴乙","parent":"合成农场"}]}}}`
				if unsupported != "" {
					item = strings.Replace(item, "]}}}", ","+unsupported+"]}}}", 1)
				}
			default:
				t.Error("duplicate dispatch")
			}
			delete(delta, "content")
			finish = "tool_calls"
			delta["tool_calls"] = []any{map[string]any{"index": 0, "id": "roster", "type": "function", "function": map[string]string{"name": "codesk_stage", "arguments": item}}}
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
	send := func() workspace.ChatPlan {
		p, e := a.PlanChat(q)
		must(t, e)
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		if unsupported != "" && q.LookupOf != "" {
			if ans.Canvas || ans.RetryReview || ans.Batch != nil || ans.ReviewNote == "" {
				t.Errorf("unsupported drawing not clarified: %+v", ans)
			}
			return p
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
			members++
		}
	}
	if members != 2 || calls.Load() != 2 {
		t.Fatal(board)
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
