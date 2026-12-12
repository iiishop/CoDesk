package extract

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestEncodedLimit(t *testing.T) {
	b := bytes.Repeat([]byte("&"), maxOutput/6+1)
	if _, _, e := Run(t.Context(), ".txt", b); !errors.Is(e, ErrIsolation) {
		t.Fatalf("escaped JSON limit: %v", e)
	}
}
func TestTimeout(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, e := Run(ctx, ".txt", []byte("ok")); !errors.Is(e, ErrIsolation) {
		t.Fatal(e)
	}
}
func TestNoWorkerNoFallback(t *testing.T) {
	if _, _, e := run(t.Context(), filepath.Join(t.TempDir(), "missing"), ".txt", []byte("private")); !errors.Is(e, ErrIsolation) {
		t.Fatal(e)
	}
}
