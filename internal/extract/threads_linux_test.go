//go:build linux && amd64

package extract

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
	"os/exec"
	"runtime"
	"testing"
)

func TestRuntimeThreads(t *testing.T) {
	if len(os.Args) > 2 && os.Args[2] == "threads" {
		if restrict() != nil {
			os.Exit(70)
		}
		// Simulate Go creating extra threads while other threads block on pipe I/O.
		ready := make(chan bool)
		for range 8 {
			go func() { runtime.LockOSThread(); ready <- true; select {} }()
			<-ready
		}
		os.Exit(0)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestRuntimeThreads$", "threads")
	cmd.Env = []string{"GOMAXPROCS=1", "GORACE=atexit_sleep_ms=0"}
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("%v %.300s", e, out)
	}
}

// Lower only a helper's hard limit. The real parser then cannot install
// its required CPU limit and must exit before the readiness marker.
func TestMarkdownRestrictionFailure(t *testing.T) {
	if len(os.Args) > 2 && os.Args[2] == "low-cpu-limit" {
		if err := unix.Setrlimit(unix.RLIMIT_CPU, &unix.Rlimit{Cur: 20, Max: 20}); err != nil {
			t.Fatal(err)
		}
		text, state, err := Run(t.Context(), ".md", []byte("中文"))
		var exit *exec.ExitError
		if !errors.Is(err, ErrIsolation) || !errors.As(err, &exit) || exit.ExitCode() != 70 || err.Error() != ErrIsolation.Error() || state != "" || text != "" {
			t.Fatal("expected sanitized sandbox failure", err)
		}
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestMarkdownRestrictionFailure$", "low-cpu-limit")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %.300s", err, out)
	}
}
