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
	"strings"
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
			Messages []struct {
				Role    string
				Content json.RawMessage
			}
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || len(q.Tools) != 3 || q.Max != 2048 || r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer private" {
			t.Error("wrong gateway request")
			w.WriteHeader(400)
			return
		}
		if len(q.Messages) < 2 || q.Messages[0].Role != "system" || string(q.Messages[0].Content) != `"system"` {
			t.Error("tool continuation replaced the approved system instruction")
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
		if i == 3 {
			fmt.Fprint(w, ": keep-alive\r\n\r\ndata: \n\n", strings.Repeat("data: "+`{"id":"a","choices":[{"index":0,"delta":{"reasoning_content":"想"}}],"padding":"`+strings.Repeat("p", 300)+`"}`+"\n\n", 900))
			fmt.Fprint(w, "data: "+`{"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
			return
		}
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"%s\"}],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":50,\"total_tokens\":150}}\n\ndata: [DONE]\n\n", delta, finish)
	}))
	defer api.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	answer, e := b.Tools(ctx, "test", ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "private"}, Prompt{System: "system", Input: "question"}, func() bool { return true }, func(ctx context.Context, name string, args json.RawMessage) (any, error) {
		if n >= 3 || name != []string{"codesk_search", "codesk_read", "codesk_stage"}[n] {
			t.Error(name)
		}
		n++
		return "accepted", nil
	})
	if e != nil || answer != "answer" || n != 3 {
		t.Fatal(e, answer, n)
	}
	for _, tc := range []struct {
		body, code string
		status     int
	}{
		{"sensitive", "model_http_error: HTTP 401", 401},
		{`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"shell"}}]}}]}`, "capability_denied", 200},
		{"data: invalid", "sse_parse_error", 200},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			fmt.Fprint(w, tc.body)
		}))
		_, err := b.Tools(t.Context(), "error", ModelConfig{BaseURL: server.URL, Model: "fixture", APIKey: "private"}, Prompt{System: "system", Input: "question"}, func() bool { return true }, func(context.Context, string, json.RawMessage) (any, error) {
			t.Error("unexpected tool execution")
			return nil, errDenied
		})
		server.Close()
		if err == nil || err.Error() != tc.code {
			t.Fatalf("expected %s got %v", tc.code, err)
		}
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
		want := ErrStaleRevision
		if bad.Name != p.Name {
			want = errDenied
		}
		if e := w.respond(b, frame{Method: f.Method, Params: &bad}); e != want {
			t.Fatal(bad, e)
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

func TestGatewayStream(t *testing.T) {
	const valid = "data: " + `{"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}` + "\n\n"
	const usage = "data: " + `{"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":3,"total_tokens":18}}` + "\n\n"
	for _, tc := range []struct {
		name, body, code string
		status           int
	}{
		{"tail", ": keep-alive\n\ndata:\n\n" + valid + usage, "", 200},
		{"missing", valid, "", 200},
		{"invalid", "data: {", "sse_parse_error", 200},
		{"empty", usage, "sse_parse_error", 200},
		{"exact", valid + ":" + strings.Repeat("x", (1<<20)-len(valid)-1), "", 200},
		{"length", strings.Replace(valid, "stop", "length", 1), "model_output_limit", 200},
		{"oversize", strings.Repeat("x", (1<<20)+1), "model_output_limit", 200},
		{"key", valid + "\n: hidden-key", "model_response_blocked", 200},
		{"splitKey", strings.Replace(valid, "ok", "hidden-", 1) + strings.Replace(valid, "ok", "key", 1), "model_response_blocked", 200},
		{"illegal", `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"shell"}}]}}]}`, "capability_denied", 200},
		{"budget", valid + strings.Replace(usage, "18", "19", 1), "budget_exceeded", 200},
		{"http400", "hidden-key", "model_http_error: HTTP 400", 400},
		{"http401", "hidden-key", "model_http_error: HTTP 401", 401},
		{"http404", "hidden-key", "model_http_error: HTTP 404", 404},
		{"http429", "hidden-key", "model_http_error: HTTP 429", 429},
		{"http503", "hidden-key", "model_http_error: HTTP 503", 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.status); fmt.Fprint(w, tc.body) }))
			defer api.Close()
			w := toolRun{ctx: t.Context(), model: ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "hidden-key"}, check: func() bool { return true }}
			data, e := w.request([]byte(`{"model":"codesk","max_tokens":2048,"stream":true}`))
			if tc.code != "" {
				if e == nil || e.Error() != tc.code || len(data) != 0 {
					t.Fatalf("expected %s, got %v", tc.code, e)
				}
				return
			}
			if e != nil || w.spent <= 0 || tc.name == "tail" && w.spent != 18 || !strings.Contains(string(data), "ok") {
				t.Fatal(w.spent, e)
			}
		})
	}
}

func TestLookupPressureReserve(t *testing.T) {
	// Reproduce the four-message continuation envelope with synthetic
	// prior usage. No tokenization or external provider is involved.
	for _, reported := range []int{5560, 6060} {
		prompt := Prompt{System: strings.Repeat("s", 7200), Input: strings.Repeat("x", 14500)}
		if !FitsLookup(prompt) {
			t.Fatal("smaller page should fit")
		}
		if toolReserve(len(prompt.System)+len(prompt.Input)+942+84+304, 4)+reported+2 > toolBudget {
			t.Fatal("continuation would exceed the cumulative budget")
		}
		prompt.Input += strings.Repeat("x", 2000)
		if FitsLookup(prompt) {
			t.Fatal("oversized page must shrink before dispatch")
		}
	}
}

func TestPrivateToolBoundary(t *testing.T) {
	for _, chat := range []bool{false, true} {
		w := &toolRun{privateChat: chat}
		if w.allowedTool("codesk_lookup") != chat || w.allowedTool("codesk_read") == chat || !w.allowedTool("codesk_stage") || !w.allowedTool("codesk_search") {
			t.Fatal(chat)
		}
	}
}

func TestChatCapabilities(t *testing.T) {
	for _, tc := range []struct {
		caps ChatCapabilities
		want string
	}{
		{ChatCapabilities{"selected", false, false}, ""},
		{ChatCapabilities{"selected", true, false}, "codesk_lookup"},
		{ChatCapabilities{"private", false, true}, "codesk_search,codesk_stage"},
		{ChatCapabilities{"private", true, true}, "codesk_search,codesk_stage,codesk_lookup"},
	} {
		w := toolRun{privateChat: true, caps: &tc.caps}
		payload := map[string]json.RawMessage{"tools": json.RawMessage(`[{"function":{"name":"codesk_read"}},{"function":{"name":"codesk_search"}},{"function":{"name":"codesk_stage"}},{"function":{"name":"codesk_lookup","parameters":{"properties":{"purpose":{"enum":["private","selected"]}}}}}]`)}
		if err := w.limitTools(payload); err != nil {
			t.Fatal(err)
		}
		var tools []struct {
			Function struct {
				Name       string
				Parameters struct {
					Properties struct{ Purpose struct{ Enum []string } }
				}
			}
		}
		if raw := payload["tools"]; raw != nil {
			if err := json.Unmarshal(raw, &tools); err != nil {
				t.Fatal(err)
			}
		}
		var names []string
		for _, tool := range tools {
			f := tool.Function
			if !w.allowedTool(f.Name) {
				t.Fatal("worker and gateway disagree")
			}
			if f.Name == "codesk_lookup" && strings.Join(f.Parameters.Properties.Purpose.Enum, ",") != tc.caps.Purpose {
				t.Fatal("purpose widened")
			}
			names = append(names, f.Name)
		}
		if strings.Join(names, ",") != tc.want {
			t.Fatalf("%v: %v", tc.caps, names)
		}
	}
}

// Inspect the serialized Pi request, including the nested edit schema.
// A personal employment endpoint must not advertise an entire roster.
func TestPrivateRosterToolSchemaPi(t *testing.T) {
	node, e := exec.LookPath("node")
	if e != nil {
		t.Fatal(e)
	}
	script, e := filepath.Abs("../../sidecar/host.mjs")
	if e != nil {
		t.Fatal(e)
	}
	b, e := Start(t.Context(), node, script, t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	for _, roster := range []bool{false, true} {
		t.Run(fmt.Sprint(roster), func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var req struct {
					Tools []struct {
						Function struct {
							Name       string
							Parameters json.RawMessage
						}
					}
				}
				if json.NewDecoder(r.Body).Decode(&req) != nil {
					t.Error("missing tool schema")
				}
				var stage string
				for _, tool := range req.Tools {
					if tool.Function.Name == "codesk_stage" {
						stage = string(tool.Function.Parameters)
					}
				}
				for _, field := range []string{"organizationSource", "canvas", "target", "changes", "action", "label", "parent"} {
					if !strings.Contains(stage, `"`+field+`":`) {
						t.Error("missing", field)
					}
				}
				for _, field := range []string{"roster", "clarify"} {
					if strings.Contains(stage, `"`+field+`":`) != roster {
						t.Error("unexpected scope", field)
					}
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: "+`{"id":"a","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
			}))
			defer api.Close()
			_, err := b.ChatTools(t.Context(), "roles", ModelConfig{BaseURL: api.URL, Model: "fixture", APIKey: "synthetic"}, Prompt{System: "system", Input: "question", RoleEvidence: true, RosterEvidence: roster}, ChatCapabilities{Purpose: "private", Lookup: true, Stage: true}, func() bool { return true }, func(context.Context, string, json.RawMessage) (any, error) { return nil, errDenied })
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
