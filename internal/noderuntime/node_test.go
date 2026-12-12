package noderuntime

import (
	"context"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestProbePrefersExplicitRealNode(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("install Node for the runtime integration test:", err)
	}
	node, err = filepath.Abs(node)
	if err != nil {
		t.Fatal(err)
	}
	got := Probe(context.Background(), node, t.TempDir())
	if got.Source != "manual" || got.State != "ready" || got.Path != node {
		t.Fatalf("%+v", got)
	}
	t.Setenv("PATH", "")
	got = Probe(context.Background(), filepath.Join(t.TempDir(), "missing"), t.TempDir())
	if got.Source == "manual" {
		t.Fatalf("missing path accepted: %+v", got)
	}
}

func TestNodeVersionFloor(t *testing.T) {
	for version, want := range map[string]bool{"v22.18.9": false, "v22.19.0": true, "v24.24.0": true, "v26.8.2": true, "v25.9.0": false, "v24.0.0-rc.1": false} {
		if got := supported(version); got != want {
			t.Errorf("%s: %v", version, got)
		}
	}
}

func TestProxyEnvironment(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "forbidden")
	t.Setenv("NODE_OPTIONS", "forbidden")
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"} {
		t.Setenv(key, "proxy-fixture")
		if !slices.Contains(Environment(), key+"=proxy-fixture") {
			t.Errorf("missing %s", key)
		}
	}
	for _, v := range Environment() {
		if strings.HasSuffix(v, "=forbidden") {
			t.Fatal("unexpected credential or injection variable")
		}
	}
}

func TestProxyFallbackScope(t *testing.T) {
	for _, name := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(name, "")
	}
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:1080")
	for _, v := range Environment() {
		k, _, _ := strings.Cut(v, "=")
		if strings.EqualFold(k, "HTTP_PROXY") || strings.EqualFold(k, "HTTPS_PROXY") {
			t.Fatal("unsupported fallback passed to Node fetch")
		}
	}
	t.Setenv("all_proxy", "http://127.0.0.1:8080")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:3128")
	env := Environment()
	if !slices.Contains(env, "HTTP_PROXY=http://127.0.0.1:3128") || !slices.Contains(env, "HTTPS_PROXY=http://127.0.0.1:8080") {
		t.Fatal("fallback should fill only the missing protocol")
	}
}
