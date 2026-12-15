package canvas

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/workspace"
)

// Replay the authorized source index suggested by Pi independently of the
// handwritten group. These tests exercise the host, not intent inference.
func TestDecision811(t *testing.T) {
	for _, x := range []struct{ id, q, query, want string }{
		{"short", "我要的是岚桥。把这家的成员排成图。", "岚桥", "A"},
		{"deny", "岚桥免了！只给岚桥分社排一张成员图。", "岚桥", "B"},
		{"compare", "请绘制岚桥分社的人员图；岚桥仅供比照。", "岚桥", "B"},
		{"correct", "先画岚桥。改主意了，换成岚桥分社，只画后者。", "岚桥", "B"},
		{"uncertain", "画一家岚桥的人员图。撞名就先问我选哪家。", "岚桥", "-"},
		{"comma", "岚桥分社不画，只画岚桥", "岚桥", "A"},
		{"stop", "岚桥分社不画。只画岚桥", "岚桥", "A"},
		{"wrongQuery", "只绘制岚桥，排除岚桥分社。", "岚桥分社", "A"},
		{"late", "起初只画岚桥", "岚桥", "A"},
		{"changed", "给岚桥做成员图", "岚桥", "A"},
		{"badIndex", "只画分社", "岚桥", "-"},
		{"unbound", "画一家", "岚桥分社", "-"},
		{"misread", "我要岚桥，不是岚桥分社", "岚桥分社", "B"},
		{"rewrite", "请替岚桥分社做张团队图，岚桥供比较。", "岚桥", "B"},
		{"branch", "仅绘制岚桥分社的人员图", "岚桥分社", "B"},
	} {
		for _, mode := range []string{"auto", "A", "B"} {
			if x.query == "岚桥分社" && mode == "A" {
				continue
			}
			if (x.id == "late" || x.id == "changed") && mode == "B" {
				continue
			}
			t.Run(x.id+"_"+mode, func(t *testing.T) {
				t.Parallel()
				root := t.TempDir()
				s := open(t, root)
				w := workspace.New(t.Context(), s.db)
				var refs []workspace.Ref
				var ids []string
				for i, name := range []string{"岚桥", "岚桥分社"} {
					o, e := w.SaveEntity(workspace.EntityDraft{Kind: "organization", Name: name})
					must(t, e)
					p, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: []string{"甲同学", "乙同学"}[i], Affiliations: []workspace.Affiliation{{OrganizationID: o.Ref.ID, IsCurrent: true, Title: "园艺"}}})
					must(t, e)
					refs = append(refs, o.Ref, p.Ref)
					ids = append(ids, o.Ref.ID, p.Ref.ID)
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
				h, e := a.GetChatHistory()
				must(t, e)
				var source atomic.Int32
				var calls atomic.Int32
				api := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
					var req struct{ Messages []json.RawMessage }
					if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) < 2 {
						t.Error("wire")
						return
					}
					tool := "codesk_lookup"
					item := fmt.Sprintf(`{"purpose":"private","scope":"workspace","query":"%s","kinds":["organization","affiliation"]}`, x.query)
					if calls.Add(1) == 2 {
						if x.id == "late" {
							if err := a.AppendChatMessage(h.SessionID, workspace.ChatMessage{ID: "new", Sender: "user", Task: "correction", Text: "刚才说错了，改为分社"}); err != nil {
								t.Error(err)
							}
						}
						input := string(req.Messages[1])
						if !strings.Contains(input, "乙同学") || strings.Contains(input, "甲同学") != (x.query == "岚桥") {
							t.Error(input)
						}
						tool = "codesk_stage"
						item = `{"item":{"roster":true}}`
						if mode != "auto" {
							o, p := "岚桥", "甲同学"
							if mode == "B" {
								o, p = "岚桥分社", "乙同学"
							}
							item = fmt.Sprintf(`{"item":{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"%s"},{"action":"node","label":"%s","parent":"%s"}]}}}`, o, p, o)
						}
						if n := source.Load(); n != 0 {
							item = strings.Replace(item, `"item":{`, fmt.Sprintf(`"item":{"organizationSource":%d,`, n), 1)
						}
					}
					data, _ := json.Marshal(map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": "roster", "type": "function", "function": map[string]string{"name": tool, "arguments": item}}}})
					out.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(out, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":900,\"completion_tokens\":120,\"total_tokens\":1020}}\n\ndata: [DONE]\n\n", data)
				}))
				defer api.Close()
				_, e = a.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "fixture", APIKey: "fixture-key"})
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
				must(t, a.AppendChatMessage(h.SessionID, workspace.ChatMessage{ID: "question", Sender: "user", Task: "find", Text: x.q}))
				q := workspace.ChatRequest{SessionID: h.SessionID, Channel: cat.Channel, Version: cat.Draft.Version, Task: "find", Question: x.q, Scope: "private", Model: "fixture", BaseURL: api.URL}
				for i := 0; i < 2; i++ {
					p, e := a.PlanChat(q)
					must(t, e)
					if i == 1 {
						for j, ref := range p.Request.Sources {
							if ref.Part == "name" && (x.want == "A" && ref.ID == ids[0] || x.want == "B" && ref.ID == ids[2]) {
								source.Store(int32(j + 1))
							}
						}
						if x.id == "badIndex" {
							source.Store(42)
						}
					}
					p.Request.Confirmed = true
					ans, e := a.Chat(p.Request)
					must(t, e)
					if i == 0 {
						if !ans.Lookup {
							t.Fatal(ans)
						}
						q.Task, q.LookupOf = "draw", q.Task
						continue
					}
					var n int
					must(t, s.db.QueryRow("SELECT count(*) FROM agent_chat_review WHERE task=? AND drawing IS NOT NULL", q.Task).Scan(&n))
					view, e := s.PreviewChatCanvas(q.Task, "")
					boards, er := s.List()
					must(t, er)
					if len(boards) != 0 || calls.Load() != 2 {
						t.Fatal("pre", boards, calls.Load())
					}
					if !ans.Canvas {
						t.Logf("%s_%s reject n=%d ticket=%t text=%s note=%s", x.id, mode, n, view.Approval.Token != "", ans.Text, ans.ReviewNote)
						if n != 0 || e == nil || view.Approval.Token != "" || ans.ReviewNote == "" {
							t.Fatal(ans)
						}
						if (x.want != "-" && x.id != "wrongQuery" && x.id != "late") && (mode == x.want || mode == "auto") {
							t.Error("missed explicit choice")
						}
						return
					}
					must(t, e)
					if x.want == "-" || x.id == "late" || x.id == "wrongQuery" || mode != "auto" && mode != x.want {
						t.Fatal("unexpected ticket", mode, x.want)
					}
					if n != 1 || view.Approval.Token == "" {
						t.Fatal("proposal")
					}
					var raw string
					must(t, s.db.QueryRow("SELECT drawing FROM agent_chat_review WHERE task=?", q.Task).Scan(&raw))
					var d struct {
						Organization access.Ref
						Bindings     []struct {
							ID, Parent string
							Source     *access.Ref
						}
					}
					must(t, json.Unmarshal([]byte(raw), &d))
					if len(d.Bindings) != 3 {
						t.Fatal(raw)
					}
					g, m := d.Bindings[1], d.Bindings[2]
					idx := 0
					if g.Source.ID == ids[2] {
						idx = 2
					}
					if d.Organization != *g.Source || d.Organization.Revision != refs[idx].Revision || g.Source.ID != ids[idx] || m.Source.ID != ids[idx+1] || m.Parent != g.ID {
						t.Fatal(raw)
					}
					if x.id == "misread" {
						if idx != 2 || view.Command.Put[1].Label != "岚桥分社" {
							t.Fatal("actual model target hidden")
						}
						s.DiscardChatCanvas(view.Approval.Token)
						if _, err := s.ConfirmChatCanvas(view.Approval); err == nil {
							t.Fatal("cancelled wrong target committed")
						}
						if bs, err := s.List(); err != nil || len(bs) != 0 {
							t.Fatal(bs, err)
						}
						return
					}
					if x.id == "changed" {
						must(t, a.AppendChatMessage(h.SessionID, workspace.ChatMessage{ID: "new", Sender: "user", Task: "correction", Text: "改成分社"}))
						if _, e = s.ConfirmChatCanvas(view.Approval); e == nil {
							t.Fatal("obsolete ticket accepted")
						}
						if again, e := s.PreviewChatCanvas(q.Task, ""); e == nil || again.Approval.Token != "" {
							t.Fatal("obsolete proposal reused")
						}
						boards, e := s.List()
						must(t, e)
						if len(boards) > 0 {
							t.Fatal(boards)
						}
						return
					}
					r, e := s.ConfirmChatCanvas(view.Approval)
					must(t, e)
					b, e := s.Get(r.CanvasID)
					must(t, e)
					ok := 0
					for _, z := range b.Elements {
						if z.ID == g.ID && z.Label == []string{"岚桥", "岚桥分社"}[idx/2] || z.ID == m.ID && z.ParentID == g.ID && z.Label == []string{"甲同学", "乙同学"}[idx/2] {
							ok++
						}
					}
					if ok != 2 || len(b.Elements) != 3 || r.Revision != 1 {
						t.Fatal(b)
					}
					got := []string{"A", "B"}[idx/2]
					t.Logf("%s_%s ids=%v proposed=%s org=%s member=%s board=%s v1", x.id, mode, ids, got, g.Source.ID, m.Source.ID, r.CanvasID)
					if got != x.want {
						t.Errorf("wrong target got %s want %s", got, x.want)
					}
				}
			})
		}
	}
}
