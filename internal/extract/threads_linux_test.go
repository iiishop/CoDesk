//go:build linux && amd64

package extract

import (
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
