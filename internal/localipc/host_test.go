package localipc

import (
	"bytes"
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/iiishop/CoDesk/internal/workspace"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestProxy(t *testing.T) {
	q := Request{V: 1, ID: "example", Workspace: "local", Args: []string{"proposal", "begin"}, Body: json.RawMessage(`{"operationId":"a","task":"t"}`)}
	if os.Getenv("CODESK_IPC_HELPER") == "1" {
		r := Call(t.Context(), os.Getenv("CODESK_IPC_TEST_ROOT"), q)
		if !r.OK {
			t.Fatal(r.Error)
		}
		return
	}
	root := t.TempDir()
	gate, e := update.Guard(root, true)
	if e != nil {
		t.Fatal(e)
	}
	db, e := store.Open(t.Context(), filepath.Join(root, store.Filename))
	if e != nil {
		t.Fatal(e)
	}
	stop, e := Start(root, workspace.New(t.Context(), db), db)
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestProxy$")
	cmd.Env = append(os.Environ(), "CODESK_IPC_HELPER=1", "CODESK_IPC_TEST_ROOT="+root)
	out, e := cmd.CombinedOutput()
	if e != nil {
		t.Error(e, string(out))
	}
	if _, e = proxy(root, bytes.Repeat([]byte{1}, 32), q); e == nil {
		t.Error("wrong key")
	}
	if r := Call(t.Context(), root, Request{V: 1, Workspace: "local", Args: []string{"proposal", "approve"}}); r.Exit() != 3 {
		t.Error("approval", r)
	}
	if e = stop(); e != nil {
		t.Fatal(e)
	}
	if r := Call(t.Context(), root, q); r.Exit() != 5 {
		t.Fatal("busy opened database")
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	if e = gate.Close(); e != nil {
		t.Fatal(e)
	}
	if r := Call(t.Context(), root, q); !r.OK {
		t.Fatal(r)
	}
	db, e = store.Open(t.Context(), filepath.Join(root, store.Filename))
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	var n int
	if e = db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&n); e != nil || n != 1 {
		t.Fatal(n, e)
	}
}
