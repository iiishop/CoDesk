package childproc

import (
	"context"
	"os"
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
