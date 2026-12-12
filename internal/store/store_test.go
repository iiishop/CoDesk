package store

import (
	"context"
	"database/sql"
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

func TestVersionOneMigrationPreservesSettings(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "工作区 A#.sqlite")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = legacy.ExecContext(ctx, initial+"PRAGMA user_version=1; INSERT INTO settings VALUES ('node.path','keep-me')"); err != nil {
		legacy.Close()
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	value, err := db.Get(ctx, "node.path")
	if err != nil || value != "keep-me" {
		t.Fatalf("settings changed: %q %v", value, err)
	}
	var version, foreignKeys int
	if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 2 {
		t.Fatalf("schema version = %d %v", version, err)
	}
	if err = db.QueryRow("PRAGMA foreign_keys").Scan(&foreignKeys); err != nil || foreignKeys != 1 {
		t.Fatalf("foreign keys = %d %v", foreignKeys, err)
	}
}
