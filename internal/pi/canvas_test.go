package pi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCanvasTurn(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs("../../sidecar/host.mjs")
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	b, err := Start(ctx, node, script, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	var seen atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || !strings.Contains(string(body), "data:image/png;base64,iVBOR") || r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer private-fixture" {
			t.Error("invalid image request")
		}
		seen.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n")
	}))
	defer api.Close()
	if supported, e := b.Vision(ctx, "unknown-model", nil); e != nil || supported {
		t.Fatal("unknown model must be text-only", e)
	}
	var vision bool
	if err = b.call(ctx, "canvas.vision.v1", &reference{Model: &ModelConfig{Model: "gpt-4o"}}, &vision, nil); err != nil || !vision {
		t.Fatalf("vision catalog: %v %v", vision, err)
	}
	cfg := ModelConfig{BaseURL: api.URL, Model: "gpt-4o", APIKey: "private-fixture"}
	prompt := Prompt{System: "read", Input: "test"}
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	for _, bad := range []string{"file:///test", strings.Repeat("a", 1400001)} {
		if _, err = b.Canvas(ctx, "s", 1, cfg, prompt, bad, func() bool { return true }); err == nil {
			t.Fatal("bad image")
		}
	}
	if _, err = b.Canvas(ctx, "s", 1, cfg, prompt, png, func() bool { return false }); err == nil {
		t.Fatal("cancelled")
	}
	reply, err := b.Canvas(ctx, "s", 1, cfg, prompt, png, func() bool { return true })
	if err != nil || reply != "ok" || seen.Load() != 1 {
		t.Fatal(reply, err, seen.Load())
	}

	// Valid at handoff and before the provider call, revoked on completion.
	var count atomic.Int32
	if _, err = b.Canvas(ctx, "late", 1, cfg, prompt, png, func() bool { return count.Add(1) < 3 }); !errors.Is(err, ErrStaleRevision) || seen.Load() != 2 {
		t.Fatal("late completion", err)
	}
	mustOverride := func(flag string) {
		if err := json.Unmarshal([]byte(`{"supportsVision":`+flag+"}"), &cfg); err != nil {
			t.Fatal(err)
		}
	}
	mustOverride("false")
	if _, err = b.Canvas(ctx, "disabled", 1, cfg, prompt, png, func() bool { return true }); err == nil || seen.Load() != 2 {
		t.Fatal("disabled image sent")
	}
	cfg.Model = "deepseek-flash"
	mustOverride("true")
	if _, err = b.Canvas(ctx, "custom", 1, cfg, prompt, png, func() bool { return true }); err != nil || seen.Load() != 3 {
		t.Fatal("custom vision", err)
	}
	for _, r := range []*reference{{Session: "s", Revision: 1, Epoch: "foreign"}, {Session: "unknown", Revision: 1, Epoch: b.Epoch()}, {Session: "s", Revision: 2, Epoch: b.Epoch()}} {
		if b.authorizeRun(r) {
			t.Fatal("invalid authority")
		}
	}
}
