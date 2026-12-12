package pi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func TestToolSession(t *testing.T) {
	node, e := exec.LookPath("node")
	if e != nil {
		t.Fatal(e)
	}
	script, _ := filepath.Abs("../../sidecar/host.mjs")
	root := t.TempDir()
	if runtime.GOOS != "windows" {
		link := filepath.Join(t.TempDir(), "tmp-link")
		if err := os.Symlink(root, link); err != nil {
			t.Fatal(err)
		}
		t.Setenv("TMPDIR", link)
		root = os.TempDir()
	}
	b, e := Start(t.Context(), node, script, filepath.Join(root, "pi"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	var h struct {
		Tools bool `json:"toolsV1"`
	}
	if e = b.call(t.Context(), "ping", nil, &h, nil); e != nil || !h.Tools {
		t.Fatal("missing negotiated toolsV1", e)
	}
	n := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Tools    []struct{ Function struct{ Name string } }
			Max      int `json:"max_tokens"`
			Messages []any
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || len(q.Tools) != 3 || q.Max != 2048 || r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer private" {
			t.Error("wrong gateway request")
			w.WriteHeader(400)
			return
		}
		i := (len(q.Messages) - 2) / 2
		delta := `{"role":"assistant","content":"answer"}`
		finish := "stop"
		if i < 3 {
			delta = fmt.Sprintf(`{"role":"assistant","tool_calls":[{"index":0,"id":"call%d","type":"function","function":{"name":"%s","arguments":"%s"}}]}`, i, []string{"codesk_search", "codesk_read", "codesk_stage"}[i], []string{`{\"query\":\"risk\"}`, `{\"chunkId\":\"a\"}`, `{\"item\":{\"id\":\"a\"}}`}[i])
			finish = "tool_calls"
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"%s\"}],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":50,\"total_tokens\":150}}\n\ndata: [DONE]\n\n", delta, finish)
	}))
	defer api.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	answer, e := b.Tools(ctx, "test", ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "private"}, Prompt{"system", "question"}, func() bool { return true }, func(ctx context.Context, name string, args json.RawMessage) (any, error) {
		if n >= 3 || name != []string{"codesk_search", "codesk_read", "codesk_stage"}[n] {
			t.Error(name)
		}
		n++
		return "accepted", nil
	})
	if e != nil || answer != "answer" || n != 3 {
		t.Fatal(e, answer, n)
	}
}

func TestToolGuards(t *testing.T) {
	ctx, stop := context.WithCancelCause(t.Context())
	defer stop(nil)
	check := func() bool { return true }
	b := &Bridge{epoch: "epoch"}
	w := toolRun{ctx: ctx, stop: stop, task: "task", session: "run", seen: map[string]bool{}, check: check}
	p := reference{Task: "task", Session: "run", Epoch: "epoch", Revision: 1, Name: "codesk_search", CallID: "one"}
	f := frame{Params: &p, Method: "tool.call"}
	for _, mutate := range []func(*reference){
		func(r *reference) { r.Task = "wrong" }, func(r *reference) { r.Session = "wrong" }, func(r *reference) { r.Revision++ }, func(r *reference) { r.Epoch = "wrong" }, func(r *reference) { r.Name = "mcp" }, func(r *reference) { r.Name = "shell" },
	} {
		bad := p
		mutate(&bad)
		bad.CallID = bad.Name
		if e := w.respond(b, frame{Method: f.Method, Params: &bad}); e == nil {
			t.Fatal(bad)
		}
	}
	w.seen = map[string]bool{}
	for i := range 12 {
		w.seen[fmt.Sprint(i)] = true
	}
	if e := w.respond(b, f); e != errBudget {
		t.Fatal(e)
	}
	raw := []byte(`{"model":"codesk","max_tokens":2048,"stream":true}`)
	w.turns = 8
	if _, e := w.request(raw); e != errBudget {
		t.Fatal(e)
	}
	w.turns = 0
	w.spent = 31000
	if _, e := w.request(raw); e != errBudget {
		t.Fatal(e)
	}
	w.seen = map[string]bool{}
	w.call = func(ctx context.Context, _ string, _ json.RawMessage) (any, error) { <-ctx.Done(); return "late", nil }
	if e := w.respond(b, f); e != context.DeadlineExceeded {
		t.Fatal(e)
	}
}
func TestGatewayRejectsRedirectAndUnmetered(t *testing.T) {
	var escaped atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { escaped.Store(true) }))
	defer target.Close()
	for _, body := range []string{"", "data: [DONE]", "data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":4096,\"total_tokens\":4097}}"} {
		api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if body == "" {
				http.Redirect(w, r, target.URL, 307)
				return
			}
			fmt.Fprint(w, body)
		}))
		w := toolRun{ctx: t.Context(), model: ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "secret"}, check: func() bool { return true }}
		if _, e := w.request([]byte(`{"model":"codesk","max_tokens":2048,"stream":true}`)); e == nil || escaped.Load() {
			t.Fatal("unsafe response")
		}
		api.Close()
	}
}

func TestGatewayRejectsExcessParallelCalls(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0},{"index":1}]}}],"usage":{"prompt_tokens":110,"completion_tokens":50,"total_tokens":160}}`)
	}))
	defer api.Close()
	w := toolRun{ctx: t.Context(), model: ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "secret"}, check: func() bool { return true }, seen: map[string]bool{}}
	for i := range 11 {
		w.seen[fmt.Sprint(i)] = true
	}
	if _, e := w.request([]byte(`{"model":"codesk","max_tokens":2048,"stream":true}`)); e != errBudget {
		t.Fatal("allowed more than twelve calls", e)
	}
}
