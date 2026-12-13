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

func TestDisclosureAndBatch(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	apply(t, s, create("a"))
	first := Element{Kind: "image", ID: "entity", Hash: upload(t, s).Hash, Bounds: Box{0, 0, 4, 3}}
	second := first
	second.ID = "next"
	second.Bounds.X = 4
	apply(t, s, edit("images", 1, "edit", first, second))
	node, err := exec.LookPath("node")
	must(t, err)
	script, err := filepath.Abs("../../sidecar/host.mjs")
	must(t, err)
	b, err := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, err)
	defer b.Close()
	bridge := func() *pi.Bridge { return b }
	agent, err := workspace.NewAgent(workspace.New(t.Context(), s.db), root, bridge)
	must(t, err)
	Attach(s, root, bridge)
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		body := string(raw)
		if err != nil || strings.Contains(body, "image_url") || strings.Contains(body, "iVBOR") || !strings.Contains(body, "补充说明") {
			t.Error("expected text only with supplement")
		}
		calls.Add(1)
		mark := strings.Replace(fixtureMark, `"row"`, `"crop"`, 1)
		if strings.Contains(body, "next") {
			mark = strings.Replace(mark, "entity", "next", 1)
		}
		reply, err := json.Marshal("[" + mark + "," + strings.Replace(mark, "arrow", "note", 1) + "]")
		if err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":%s},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", reply)
	}))
	defer api.Close()
	cfg := workspace.ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "gpt-4o", APIKey: "local-test-key"}
	_, err = agent.SetModelConfig(cfg)
	must(t, err)
	q := selected(t, s)
	q.Path = []Point{{14, 18, 0}, {22, 18, 0}, {22, 28, 0}, {14, 28, 0}}
	v, err := s.Prepare(q)
	must(t, err)
	if v.Vision || v.BaseURL != api.URL || v.Question != q.Question || v.CropDigest != digest([]byte(v.PNG)) || v.QuestionDigest != digest([]byte(q.Question)) {
		t.Fatal("bad preview")
	}
	text := textRequest(v, nil, true)
	text.Supplement = "补充说明"
	official := workspace.ModelSettings{Provider: "openai", Model: "gpt-4o", APIKey: "never-send"}
	_, err = agent.SetModelConfig(official)
	must(t, err)
	if _, err = s.legacyAsk(text); err == nil {
		t.Fatal("stale text ticket upgraded")
	}
	visual, err := s.Prepare(q)
	must(t, err)
	if !visual.Vision || visual.BaseURL != "https://api.openai.com/v1" {
		t.Fatal("vision catalog")
	}
	textVisual := textRequest(visual, nil, true)
	if data, err := textVisual.release(visual); err != nil || data != "" {
		t.Fatal("text allowed image")
	}
	imageRequest := textVisual
	imageRequest.Mode = "image"
	if data, err := imageRequest.release(visual); err != nil || "data:image/png;base64,"+data != visual.PNG {
		t.Fatal("wrong image")
	}
	for _, bad := range []string{"unconfirmed", "mode", "digest", "question", "ticket", "supplement"} {
		req := imageRequest
		switch bad {
		case "unconfirmed":
			req.Confirmed = false
		case "mode":
			req.Mode = ""
		case "digest":
			req.CropDigest = "wrong"
		case "question":
			req.QuestionDigest = "wrong"
		case "ticket":
			req.TicketID = v.Ticket
		case "supplement":
			req.Supplement = "x"
		}
		if _, err := req.release(visual); err == nil {
			t.Fatal(bad)
		}
	}
	_, err = agent.SetModelConfig(cfg)
	must(t, err)
	if _, err = s.legacyAsk(imageRequest); err == nil || calls.Load() != 0 {
		t.Fatal("configuration drift")
	}
	v, err = s.Prepare(q)
	must(t, err)
	q.FrameID = "next"
	other, err := s.Prepare(q)
	must(t, err)
	ask := func(v Preview) Answer {
		r := textRequest(v, nil, true)
		r.Supplement = "补充说明"
		answer, err := s.legacyAsk(r)
		must(t, err)
		if len(answer.Elements) != 2 {
			t.Fatal("expected two proposals")
		}
		return answer
	}
	left, right := ask(v), ask(other)
	// The desktop host accessor takes the desktop lock. Settings writes hold
	// that lock before acquiring the single database connection.
	s.host = func() *pi.Bridge {
		if s.db.Stats().InUse != 0 {
			t.Fatal("host lock requested inside transaction")
		}
		return b
	}
	if calls.Load() != 2 {
		t.Fatal("call count")
	}
	keep := func(v Preview, a Answer) Retention { return Retention{v.Ticket, []string{a.Elements[0].ID}} }
	batch := Acceptance{"batch", "a", 2, v.HostEpoch, []Retention{keep(v, left), keep(other, right)}}
	bypass := left.Elements[0]
	reject(t, s, edit("bypass", 2, "edit", bypass))
	bypass.Anchor = nil
	reject(t, s, edit("stripped", 2, "edit", bypass))
	checkEmpty := func() {
		b := board(t, s)
		if b.Canvas.Revision != 2 || len(b.Elements) != 2 {
			t.Fatal("partial commit")
		}
		var count int
		must(t, s.db.QueryRow("SELECT count(*) FROM canvas_op WHERE id='batch'").Scan(&count))
		if count != 0 {
			t.Fatal("unexpected receipt")
		}
	}
	for _, bad := range []string{"cross", "dup", "missing", "expired", "host", "base", "all", "duplicateTicket"} {
		a := batch
		a.Items = append([]Retention(nil), batch.Items...)
		turn := s.turns[other.Ticket]
		until := turn.until
		switch bad {
		case "cross":
			a.Items[1].KeepProposalIDs = []string{left.Elements[1].ID}
		case "dup":
			a.Items[1].KeepProposalIDs = []string{right.Elements[0].ID, right.Elements[0].ID}
		case "missing":
			a.Items[1].TicketID = "fake"
		case "expired":
			turn.until = time.Time{}
		case "host":
			a.HostEpoch = "stale"
		case "base":
			a.BaseRevision++
		case "all":
			a.Items[0].KeepProposalIDs = nil
			a.Items[1].KeepProposalIDs = nil
		case "duplicateTicket":
			a.Items[1] = a.Items[0]
		}
		if _, err = s.Accept(a); err == nil {
			t.Fatal(bad)
		}
		turn.until = until
		checkEmpty()
	}
	_, err = s.db.Exec("CREATE TEMP TRIGGER no_receipt BEFORE INSERT ON canvas_op BEGIN SELECT RAISE(ABORT,'receipt failure'); END")
	must(t, err)
	if _, err = s.Accept(batch); err == nil {
		t.Fatal("expected rollback")
	}
	checkEmpty()
	_, err = s.db.Exec("DROP TRIGGER no_receipt")
	must(t, err)
	left.Elements[0].Label = "forged"
	left.Elements[0].Edge.To.X = 999
	for range 2 {
		rev, err := s.Accept(batch)
		must(t, err)
		if rev != 3 {
			t.Fatal(rev)
		}
	}
	saved := board(t, s)
	if len(saved.Elements) != 4 || saved.Canvas.Revision != 3 {
		t.Fatal("batch incomplete")
	}
	for _, e := range saved.Elements {
		if e.Label == "forged" || e.Edge != nil && e.Edge.To.X == 999 {
			t.Fatal("accepted client mutation")
		}
		if e.Kind == "note" {
			t.Fatal("omitted proposal persisted")
		}
	}
	altered := batch
	altered.Items = batch.Items[:1]
	if _, err = s.Accept(altered); err == nil || err.Error() != "operation_id_reused" {
		t.Fatal("reused op", err)
	}
	apply(t, s, edit("undo", 3, "undo"))
	if len(board(t, s).Elements) != 2 {
		t.Fatal("undo")
	}
	must(t, s.db.Close())
	s = open(t, root)
	rev, err := s.Accept(batch)
	must(t, err)
	if rev != 3 || board(t, s).Canvas.Revision != 4 || len(board(t, s).Elements) != 2 {
		t.Fatal("replayed after restart")
	}
}

func textRequest(v Preview, keys []string, confirmed bool) AskRequest {
	return AskRequest{TicketID: v.Ticket, Mode: "text_only", Keys: keys, Confirmed: confirmed, QuestionDigest: v.QuestionDigest, CropDigest: v.CropDigest}
}
