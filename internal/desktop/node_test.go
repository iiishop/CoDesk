package desktop

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/transfer"
)

func TestNodeRecovery(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs("../../sidecar/host.mjs")
	if err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"refresh", "manual", "cancelled"} {
		t.Run(op, func(t *testing.T) {
			root := t.TempDir()
			s, _, _, _, _, stop := New(t.Context(), root, filepath.Join(root, "missing.mjs"), "0.1.1", nil, nil)
			t.Cleanup(func() {
				stop()
				if _, err := s.db.Get(context.Background(), "node.path"); err == nil {
					t.Error("storage not closed")
				}
				db, e := store.Open(context.Background(), filepath.Join(root, store.Filename))
				if e != nil {
					t.Fatal(e)
				}
				if e = db.Close(); e != nil {
					t.Error(e)
				}
			})
			if s.http.Timeout <= 2*time.Minute {
				t.Error("Node still has short total timeout")
			}
			// Only the platform-specific archive transfer is substituted. Run the
			// actual Node probe, failing Pi handshake, recovery and SQLite settings.
			if err := s.SetDownloadLanes(4); err != nil {
				t.Fatal(err)
			}
			s.install = func(ctx context.Context, _ *http.Client, _ string, lanes int, progress transfer.Progress) error {
				if lanes != 4 {
					t.Fatalf("lanes %d", lanes)
				}
				progress(10, 10)
				if op == "cancelled" {
					s.CancelNodeInstall()
				}
				return ctx.Err()
			}
			if err := s.InstallNode(); err == nil {
				t.Fatal("expected installation failure")
			}
			failed := s.GetStatus()
			if op == "cancelled" {
				if failed.NodeInstall.Phase != "cancelled" {
					t.Fatal(failed.NodeInstall)
				}
			} else if failed.NodeInstall.Phase != "failed" || failed.NodeInstall.FailedPhase != "connecting" || !strings.Contains(failed.PiError, "MODULE_NOT_FOUND") || failed.NodeInstall.Message != failed.PiError {
				t.Fatalf("wrong failure: %+v", failed.NodeInstall)
			}
			s.sidecar = script
			var err error
			if op == "manual" {
				err = s.SetNodePath(node)
			} else {
				err = s.RefreshNode()
			}
			if err != nil {
				t.Fatal(err)
			}
			v := s.GetStatus()
			if v.PiState != "ready" || v.Node.State != "ready" || v.PiError != "" || v.NodeInstall != (NodeInstallation{Phase: "idle"}) {
				t.Fatalf("recovered Pi=%s, install=%+v", v.PiState, v.NodeInstall)
			}
		})
	}
}

func TestUnexpectedExitStatus(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "exit.mjs")
	code := `process.stdin.once("data",data=>{
 const {id}=JSON.parse(data);
 process.stdout.write(JSON.stringify({id,jsonrpc:"2.0",result:{protocol:2,sdk:"pi"}})+"\n",()=>{
 process.stderr.write("TypeError: token=private-fixture",()=>process.exit(23))
 })
 })`
	if err := os.WriteFile(file, []byte(code), 0600); err != nil {
		t.Fatal(err)
	}
	s, _, _, _, _, stop := New(t.Context(), root, file, "0.1.1", nil, nil)
	defer stop()
	if err := s.RefreshNode(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for s.bridge.Alive() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	v := s.GetStatus()
	if v.PiState != "offline" || !strings.Contains(v.PiError, "TypeError") || !strings.Contains(v.PiError, "23") || strings.Contains(v.PiError, "private-fixture") {
		t.Fatal("missing or unsafe exit diagnostic")
	}
}
