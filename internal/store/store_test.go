package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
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
	if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 3 {
		t.Fatalf("schema version = %d %v", version, err)
	}
	if err = db.QueryRow("PRAGMA foreign_keys").Scan(&foreignKeys); err != nil || foreignKeys != 1 {
		t.Fatalf("foreign keys = %d %v", foreignKeys, err)
	}
}

func TestReportRollback(t *testing.T) {
	db, err := Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	// End SQLite's transaction behind database/sql so the driver's rollback fails.
	if _, err = tx.Exec("ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	original := errors.New("write failed")
	result := original
	ReportRollback(tx, &result)
	if !errors.Is(result, original) || !strings.Contains(result.Error(), "rollback:") {
		t.Fatalf("lost failure: %v", result)
	}
	previous := result
	ReportRollback(tx, &result)
	if result != previous {
		t.Fatalf("finished transaction: %v", result)
	}
}

func TestCanvasMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), Filename)
	for range 2 {
		db, err := Open(t.Context(), path)
		if err != nil {
			t.Fatal(err)
		}
		for _, table := range []string{"canvas", "canvas_element", "canvas_history", "canvas_op", "asset", "asset_ref"} {
			var count int
			if err = db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil {
				t.Fatal(err)
			}
		}
		if err = db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
