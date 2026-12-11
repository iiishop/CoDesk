package pi

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSidecarHandshakeIsolationAbortAndStaleRevision(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("install Node for the sidecar integration test:", err)
	}
	script, _ := filepath.Abs("../../sidecar/host.mjs")
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	b, err := Start(ctx, node, script, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := b.Open(ctx, "alpha", 1); err != nil {
		t.Fatal(err)
	}
	if err := b.Open(ctx, "bravo", 1); err != nil {
		t.Fatal(err)
	}
	if err := b.Open(ctx, "alpha", 2); err != nil {
		t.Fatal(err)
	}
	if err := b.Abort(ctx, "alpha", 1); !errors.Is(err, ErrStaleRevision) {
		t.Fatalf("stale revision got %v", err)
	}
	if err := b.Abort(ctx, "alpha", 2); err != nil {
		t.Fatal(err)
	}
	if err := b.Abort(ctx, "bravo", 1); err != nil {
		t.Fatal("other session was affected:", err)
	}
}
