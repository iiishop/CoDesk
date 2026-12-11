package update

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestInstallResultReportsTransactionOutcome(t *testing.T) {
	startupError := errors.New("replacement failed")
	for _, scenario := range []struct {
		name   string
		prefix string
	}{
		{"success", "installed"},
		{"before replacement", "failed: "},
		{"candidate move failed", "rolled_back: "},
		{"startup failed", "rolled_back: "},
		{"backup already exists", "recovery_required: "},
		{"restore move blocked", "recovery_required: "},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			root := t.TempDir()
			live, staged := filepath.Join(root, "live"), filepath.Join(root, "staged")
			backup := live + ".codesk-backup"
			for _, dir := range []string{live, staged} {
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			switch scenario.name {
			case "before replacement":
				cancel()
			case "candidate move failed":
				if err := os.Remove(staged); err != nil {
					t.Fatal(err)
				}
			case "backup already exists":
				if err := os.Mkdir(backup, 0700); err != nil {
					t.Fatal(err)
				}
			}
			err := replace(ctx, live, staged, func(context.Context) error {
				switch scenario.name {
				case "success":
					return nil
				case "restore move blocked":
					if err := os.Mkdir(staged, 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(staged, "blocker"), []byte("test"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				return startupError
			})
			got := installResult(err)
			if scenario.prefix == "installed" {
				if got != "installed" {
					t.Fatalf("got %q, want installed", got)
				}
			} else if !strings.HasPrefix(got, scenario.prefix) {
				t.Fatalf("got %q, want prefix %q", got, scenario.prefix)
			}
			if scenario.prefix == "recovery_required: " {
				if _, err := os.Stat(backup); err != nil {
					t.Fatalf("required backup is missing: %v", err)
				}
				if !strings.Contains(got, backup) {
					t.Fatalf("outcome omits backup path: %q", got)
				}
			}
			if err := writeInstallResult(root, "installing"); err != nil {
				t.Fatal(err)
			}
			if err := writeInstallResult(root, got); err != nil {
				t.Fatal(err)
			}
			if result := LastResult(root); result != got {
				t.Fatalf("persisted %q, want %q", result, got)
			}
		})
	}
}

func TestInstallResultRequiresRecoveryWhenWorkspaceRestoreFails(t *testing.T) {
	ctx := context.Background()
	data := t.TempDir()
	db, err := store.Open(ctx, filepath.Join(data, store.Filename))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	apps := t.TempDir()
	live, staged := filepath.Join(apps, "live"), filepath.Join(apps, "staged")
	for _, dir := range []string{live, staged} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	err = replaceWorkspace(ctx, live, staged, data, func(context.Context) error {
		journal := filepath.Join(data, store.Filename+"-wal")
		if err := os.Mkdir(journal, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(journal, "blocker"), []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
		return errors.New("replacement failed after opening workspace")
	})
	backups, globErr := filepath.Glob(filepath.Join(data, ".pre-update-*", store.Filename))
	if globErr != nil || len(backups) != 1 {
		t.Fatalf("expected one SQLite recovery copy, got %v (%v)", backups, globErr)
	}
	got := installResult(err)
	if !strings.HasPrefix(got, "recovery_required: ") || !strings.Contains(got, backups[0]) {
		t.Fatalf("workspace restore failure reported as %q", got)
	}
}
