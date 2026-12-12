package pi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Exercise the actual Pi adapter, host error filter and JSON-RPC bridge.
// Only the provider is a local OpenAI-compatible HTTP fixture.
func TestModelConnectivity(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	host, err := filepath.Abs("../../sidecar/host.mjs")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("NO_PROXY", "127.0.0.1")
	t.Setenv("no_proxy", "127.0.0.1")
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	b, err := Start(ctx, node, host, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	const key = "private-key-fixture"
	const model = "deepseek-reasoner"
	for _, tc := range []struct {
		name                   string
		status                 int
		finish, text, thinking string
		generate               bool
		want                   string
	}{
		{"unauthorized", 401, "", "", "", false, "HTTP 401"},
		{"forbidden", 403, "", "", "", false, "HTTP 403"},
		{"missing", 404, "", "", "", false, "HTTP 404"},
		{"quota", 429, "", "", "", false, "HTTP 429"},
		{"other client", 422, "", "", "", false, "HTTP 422"},
		{"upstream", 503, "", "", "", true, "HTTP 503"},
		{"reasoning", 200, "length", "", "valid reasoning", false, ""},
		{"partial", 200, "length", "valid text", "", false, ""},
		{"ordinary", 200, "stop", "OK", "", false, ""},
		{"empty", 200, "length", " ", "", false, "empty or invalid"},
		{"echo", 200, "length", "OK", key, false, "empty or invalid"},
		{"echo on stop", 200, "stop", "OK", key, false, "empty or invalid"},
		{"oversize", 200, "length", "", strings.Repeat("a", 32001), false, "empty or invalid"},
		{"filtered", 200, "content_filter", "partial", "", false, "model request failed"},
		{"generation remains strict", 200, "length", "partial", "", true, "exceeded the output limit"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Model  string
					Stream bool
					Tokens int `json:"max_tokens"`
				}
				if r.Method != http.MethodPost || r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer "+key || json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != model || !body.Stream {
					t.Error("invalid provider request")
					http.Error(w, "bad request", 400)
					return
				}
				if tc.generate && body.Tokens != 4096 || !tc.generate && (body.Tokens <= 16 || body.Tokens > 1024) {
					t.Errorf("unexpected token budget %d", body.Tokens)
				}
				if tc.status != 200 {
					w.Header().Set("x-should-retry", "false")
					http.Error(w, "upstream-private-body "+key, tc.status)
					return
				}
				delta := map[string]string{"role": "assistant", "content": tc.text, "reasoning_content": tc.thinking}
				data, err := json.Marshal(delta)
				if err != nil {
					t.Error(err)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":%q}]}\n\ndata: [DONE]\n\n", data, tc.finish)
			}))
			defer srv.Close()
			cfg := ModelConfig{Model: model, BaseURL: srv.URL, APIKey: key}
			var err error
			if tc.generate {
				_, err = b.Generate(ctx, "run", 1, cfg, Prompt{System: "brief", Input: "test"}, func() bool { return true })
			} else {
				err = b.TestModel(ctx, cfg)
			}
			if err != nil && (strings.Contains(err.Error(), key) || strings.Contains(err.Error(), "upstream-private-body")) {
				t.Fatal("provider details escaped")
			}
			// The settings UI reserves "sidecar" for local runtime failures.
			if !tc.generate && err != nil && strings.Contains(strings.ToLower(err.Error()), "sidecar") {
				t.Error("provider response labelled as a runtime failure")
			}
			if tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}
