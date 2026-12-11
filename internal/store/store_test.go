package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestMigrationReopenAndFTS(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace.sqlite")
	for range 2 {
		db, err := Open(context.Background(), path)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Check(context.Background()); err != nil {
			t.Fatal(err)
		}
		if err := db.Set(context.Background(), "node.path", "fixture"); err != nil {
			t.Fatal(err)
		}
		got, err := db.Get(context.Background(), "node.path")
		if err != nil || got != "fixture" {
			t.Fatalf("persisted setting = %q, %v", got, err)
		}
		db.Close()
	}
}
