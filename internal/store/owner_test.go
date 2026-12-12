package store

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestExclusiveOpen(t *testing.T) {
	if path := os.Getenv("CODESK_TEST_LOCK_PATH"); path != "" {
		db, err := Open(t.Context(), path)
		if err == nil {
			db.Close()
			t.Fatal("second writer opened")
		}
		if !strings.Contains(err.Error(), "OWNER_BUSY") {
			t.Fatal(err)
		}
		return
	}
	path := filepath.Join(t.TempDir(), Filename)
	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestExclusiveOpen$")
	cmd.Env = append(os.Environ(), "CODESK_TEST_LOCK_PATH="+path)
	out, err := cmd.CombinedOutput()
	if e := db.Close(); e != nil {
		t.Fatal(e)
	}
	if err != nil {
		t.Fatal(err, string(out))
	}
	db, err = Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
}
