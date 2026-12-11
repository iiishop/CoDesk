package noderuntime

import (
	"context"
	"os/exec"
	"path/filepath"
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
