package canvas

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/workspace"
)

const fixtureMark = `{"version":"annotation.v1","requestId":"ask","baseRevision":2,"frameId":"entity","anchor":"row","shape":"arrow","text":"跟进","lifetime":"temporary","x":0.1,"y":0.2,"endX":0.9,"endY":0.7}`

func TestAgentTurn(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	setup(t, s)
	apply(t, s, create("a"))
	w := workspace.New(t.Context(), s.db)
	x, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "甲"})
	must(t, err)
	e := projection(x.Ref, "甲")
	h := e.Frame.Hits[0]
	h.ElementKey = "private"
	h.Excerpt = "person"
	e.Frame.Hits = append(e.Frame.Hits, h)
	apply(t, s, edit("frame", 1, "edit", e))
	node, err := exec.LookPath("node")
	must(t, err)
	script, err := filepath.Abs("../../sidecar/host.mjs")
	must(t, err)
	b, err := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, err)
	defer b.Close()
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		if err != nil || strings.Contains(string(raw), "private") || !strings.Contains(string(raw), "甲") {
			t.Error("wrong disclosure")
		}
		calls.Add(1)
		if strings.Contains(string(raw), "data:image") {
			t.Error("unknown endpoint received image")
		}
		response := "[" + fixtureMark + "]"
		if strings.Contains(string(raw), "widget.v1") {
			response = sample
		}
		reply, _ := json.Marshal(response)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":%s},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", reply)
	}))
	defer api.Close()
	bridge := func() *pi.Bridge { return b }
	agent, err := workspace.NewAgent(w, root, bridge)
	must(t, err)
	_, err = agent.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "fixture", APIKey: "sample-key"})
	must(t, err)
	Attach(s, root, bridge)
	q := selected(t, s)
	v, err := s.Prepare(q)
	must(t, err)
	if _, err = s.legacyAsk(textRequest(v, nil, true)); err == nil {
		t.Fatal("ambiguous")
	}
	if _, err = s.legacyAsk(textRequest(v, []string{"row"}, false)); err == nil {
		t.Fatal("implicit")
	}
	s.Discard(v.Ticket)
	if _, err = s.legacyAsk(textRequest(v, []string{"row"}, true)); err == nil {
		t.Fatal("cancelled")
	}
	v, err = s.Prepare(q)
	must(t, err)
	result, err := s.legacyAsk(textRequest(v, []string{"row"}, true))
	must(t, err)
	if calls.Load() != 1 || len(result.Elements) != 1 || result.Elements[0].Edge == nil || board(t, s).Canvas.Revision != 2 {
		t.Fatal(result)
	}
	widgetQ := q
	widgetQ.Intent = "widget"
	widgetQ.RequestID = "widget"
	preview, err := s.Prepare(widgetQ)
	must(t, err)
	generated, err := s.legacyAsk(textRequest(preview, []string{"row"}, true))
	must(t, err)
	if generated.Tree != sample || board(t, s).Canvas.Revision != 2 {
		t.Fatal("widget auto placed")
	}
	batch := Acceptance{"accept", "a", 2, v.HostEpoch, []Retention{{v.Ticket, []string{result.Elements[0].ID}}}}
	turn := s.turns[v.Ticket]
	host := turn.hostEpoch
	turn.hostEpoch = "old"
	if _, err = s.Accept(batch); err == nil {
		t.Fatal("stale host")
	}
	turn.hostEpoch = host
	until := turn.until
	turn.until = time.Time{}
	if _, err = s.Accept(batch); err == nil {
		t.Fatal("expired")
	}
	turn.until = until
	for range 2 {
		rev, err := s.Accept(batch)
		must(t, err)
		if rev != 3 {
			t.Fatal(rev)
		}
	}
	saved := result.Elements[0]
	saved.Label = "可编辑"
	apply(t, s, edit("move", 3, "edit", saved))
	apply(t, s, edit("undoMove", 4, "undo"))
	apply(t, s, edit("undo", 5, "undo"))
	if len(board(t, s).Elements) != 1 {
		t.Fatal("not single step")
	}
	q.BaseRevision = 6
	preview, err = s.Prepare(q)
	must(t, err)
	_, err = agent.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "fixture", APIKey: "another-key"})
	must(t, err)
	if _, err = s.legacyAsk(textRequest(preview, []string{"row"}, true)); err == nil || calls.Load() != 2 {
		t.Fatal("stale credential accepted")
	}
	Attach(s, root, func() *pi.Bridge { return nil })
	preview, err = s.Prepare(q)
	must(t, err)
	if preview.State != "needs_runtime" || preview.Ticket != "" {
		t.Fatal("runtime fallback")
	}
	var links int
	must(t, s.db.QueryRow("SELECT count(*) FROM object_link").Scan(&links))
	if links != 0 {
		t.Fatal("relationship created")
	}
	if _, err = w.ResolveEntity(x.Ref.ID); err != nil {
		t.Fatal(err)
	}
}

func TestAnnotationContract(t *testing.T) {
	e := projection(workspace.Ref{Kind: "entity", ID: "one", Revision: 2}, "甲")
	a := turn{frame: e, q: Selection{FrameID: "entity", RequestID: "ask", BaseRevision: 2}}
	marks := map[string]Hit{"row": e.Frame.Hits[0]}
	for _, p := range [][2]string{{"ask", "stale"}, {"entity", "other"}, {"Revision\":2", "Revision\":1"}, {"0.9", "1.01"}, {"0.1", "-0.1"}, {"arrow", "link"}, {"row", "unknown"}, {"temporary", "persistent"}, {"跟进", "<img>"}, {"0.1", "1e400"}, {`"x":`, `"action":"create","x":`}} {
		if _, err := annotations(&a, marks, "["+strings.Replace(fixtureMark, p[0], p[1], 1)+"]"); err == nil {
			t.Fatal(p)
		}
	}
	for _, k := range []string{"box", "note", "arrow"} {
		v, err := annotations(&a, marks, "["+strings.Replace(fixtureMark, "arrow", k, 1)+"]")
		must(t, err)
		if v[0].Anchor.Ref != e.Frame.Source {
			t.Fatal("anchor")
		}
	}
	if _, err := annotations(&a, marks, "["+strings.Repeat(fixtureMark+",", 12)+fixtureMark+"]"); err == nil {
		t.Fatal("over limit")
	}
}
func TestPreventForgedAnchor(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	reject(t, s, edit("forge", 1, "edit", Element{ID: "n", Kind: "note", Bounds: unit, Anchor: &Anchor{FrameID: "fake", Region: unit}}))
}

func TestFreeAndVisionTurns(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	setup(t, s)
	apply(t, s, create("a"))
	w := workspace.New(t.Context(), s.db)
	_, err := w.Archive(workspace.ImportFile{Operation: "doc", Name: "doc.txt", Data: []byte("进度延期"), Folder: "root"})
	must(t, err)
	img := Element{Kind: "image", ID: "entity", Hash: upload(t, s).Hash, Bounds: Box{0, 0, 4, 3}}
	lane := Element{ID: "pool", Kind: "shape", Version: 1, StencilID: "lane", Bounds: unit, Label: "泳道"}
	note := Element{ID: "n", Kind: "note", ParentID: "pool", Label: "便签", Bounds: unit, Ports: []Port{{"out", 1, .5, "right"}}}
	edge := Element{ID: "e", Kind: "edge", Edge: &Edge{From: End{"n", "out", 1, .5}, To: End{X: 0, Y: 0}}}
	pen := Element{ID: "ink", Kind: "pen", Bounds: unit, Stroke: &Stroke{Width: 1, Algorithm: "perfect-freehand@1.2.2", Points: []Point{{0, 0, 0}, {1, 1, 0}}}}
	apply(t, s, edit("put", 1, "edit", img, lane, note, edge, pen))
	node, err := exec.LookPath("node")
	must(t, err)
	script, err := filepath.Abs("../../sidecar/host.mjs")
	must(t, err)
	b, err := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, err)
	defer b.Close()
	bridge := func() *pi.Bridge { return b }
	agent, err := workspace.NewAgent(w, root, bridge)
	must(t, err)
	Attach(s, root, bridge)
	var count atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		body := string(data)
		n := count.Add(1)
		if strings.Contains(body, "iVBOR") != (n == 1) || strings.Contains(body, "便签") != (n == 2) || strings.Contains(body, "进度延期") != (n >= 3) {
			t.Error("wrong disclosure", n)
		}
		mark := strings.Replace(fixtureMark, "row", "crop", 1)
		if n != 1 {
			mark = strings.Replace(mark, "entity", "", 1)
		}
		reply := "[" + mark + "]"
		if n == 4 {
			reply = sample
		}
		raw, _ := json.Marshal(reply)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":%s},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", raw)
	}))
	defer api.Close()
	yes := true
	_, err = agent.SetModelConfig(workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "deepseek-flash", SupportsVision: &yes, APIKey: "fixture-key"})
	must(t, err)
	q := selected(t, s)
	for n := 1; n <= 4; n++ {
		if n == 2 {
			q.FrameID = ""
		}
		if n == 3 {
			q.Path = nil
			q.Question = "进度"
			q.Search = "  "
			blank, err := s.Prepare(q)
			must(t, err)
			if blank.Evidence != nil {
				t.Fatal("blank search used the question as a workspace query")
			}
			q.Search = "进度"
			q.Placement = &Box{100, 200, 500, 400}
		}
		if n == 4 {
			q.Intent = "widget"
		}
		v, e := s.Prepare(q)
		must(t, e)
		if n == 2 && len(v.Drawing) != 4 {
			t.Fatal(v.Drawing)
		}
		req := textRequest(v, nil, true)
		if n == 1 {
			if !v.Vision {
				t.Fatal("vision")
			}
			req.Mode = "image"
		}
		a, e := s.legacyAsk(req)
		must(t, e)
		if n == 4 {
			if a.Tree != sample {
				t.Fatal(a)
			}
		} else if len(a.Elements) != 1 || n == 3 && a.Elements[0].Edge.From.X != 150 {
			t.Fatal(a)
		}
	}
	if count.Load() != 4 {
		t.Fatal(count.Load())
	}
}
