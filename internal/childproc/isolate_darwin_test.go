package childproc

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBadSandboxRule(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	out, e := CommandContext(ctx, "/usr/bin/sandbox-exec", "-p", "(broken-policy", "-D", "WORKER="+exe, exe, "-test.run=^$").CombinedOutput()
	if e == nil || ctx.Err() != nil || len(out) == 0 {
		t.Fatal(string(out), e)
	}
}

// Exercise dyld and runtime initialization with no document or host secrets.
// Production parsing intentionally does not forward worker stderr.
func TestSandboxBootstrap(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	path, e := filepath.EvalSymlinks(exe)
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	cmd := CommandContext(ctx, "/usr/bin/sandbox-exec", "-p", profile, "-D", "WORKER="+path, path, "-test.run=^$")
	cmd.Env = environment
	cmd.Dir = "/"
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("sandbox bootstrap: %v %.2048s", e, out)
	}
}
