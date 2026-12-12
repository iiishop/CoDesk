package store

import (
	"path/filepath"
	"testing"
)

func TestArchive(t *testing.T) {
	root := t.TempDir()
	db, err := Open(t.Context(), filepath.Join(root, Filename))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err = db.QueryRow("select count(*) from folder").Scan(&n); err != nil || n != 1 {
		t.Fatal(n, err)
	}
}
