package update

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestSQLiteBackupCleanupResult(t *testing.T) {
	for _, tc := range []struct {
		name  string
		block bool
	}{{"clean", false}, {"retained copy", true}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			data := t.TempDir()
			database := filepath.Join(data, store.Filename)
			setWorkspaceVersion(t, database, "old")
			live, staged := updateFixture(t)
			var backup string
			err := replaceWorkspace(ctx, live, staged, data, func(context.Context) error {
				assertLiveVersion(t, live, "new")
				setWorkspaceVersion(t, database, "new")
				backups, err := filepath.Glob(filepath.Join(data, ".pre-update-*", store.Filename))
				if err != nil || len(backups) != 1 {
					t.Fatalf("expected one recovery copy, got %v (%v)", backups, err)
				}
				backup = backups[0]
				if tc.block {
					preventCleanup(t, backup)
				}
				return nil
			})

			assertCleanupResult(t, err, backup, tc.block)
			assertLiveVersion(t, live, "new")
			db, err := store.Open(ctx, database)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if value, err := db.Get(ctx, "fixture"); err != nil || value != "new" {
				t.Fatalf("live SQLite value = %q, %v; want new", value, err)
			}
		})
	}
}

func TestApplicationBackupCleanupResult(t *testing.T) {
	live, staged := updateFixture(t)
	backup := filepath.Join(live+".codesk-backup", "version")
	err := replace(context.Background(), live, staged, func(context.Context) error {
		assertLiveVersion(t, live, "new")
		preventCleanup(t, backup)
		return nil
	})
	assertCleanupResult(t, err, backup, true)
	assertLiveVersion(t, live, "new")
}

func assertCleanupResult(t *testing.T, err error, retainedFile string, wantRetained bool) {
	t.Helper()
	result := installResult(err)
	if wantRetained {
		if _, err := os.Stat(retainedFile); err != nil {
			t.Fatalf("fixture must leave %s in place: %v", retainedFile, err)
		}
		if !strings.HasPrefix(result, "recovery_required: ") || !strings.Contains(result, filepath.Dir(retainedFile)) {
			t.Fatalf("retained %s but reported %q", retainedFile, result)
		}
	} else {
		if _, err := os.Stat(filepath.Dir(retainedFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("recovery directory wasn't cleaned: %v", err)
		}
		if result != "installed" {
			t.Fatalf("successful cleanup reported %q", result)
		}
	}
	state := t.TempDir()
	if err := writeInstallResult(state, result); err != nil {
		t.Fatal(err)
	}
	if got := LastResult(state); got != result {
		t.Fatalf("persisted %q, want %q", got, result)
	}
}

func preventCleanup(t *testing.T, file string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		// A regular Go file handle lacks FILE_SHARE_DELETE.
		handle, err := os.Open(file)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := handle.Close(); err != nil {
				t.Error(err)
			}
		})
		return
	}
	if os.Geteuid() == 0 {
		t.Skip("permission-denied fixture requires an unprivileged user")
	}
	dir := filepath.Dir(file)
	t.Cleanup(func() {
		if err := os.Chmod(dir, 0700); err != nil {
			t.Error(err)
		}
	})
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
}

func setWorkspaceVersion(t *testing.T, path, version string) {
	t.Helper()
	ctx := context.Background()
	db, err := store.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(db.Set(ctx, "fixture", version), db.Close()); err != nil {
		t.Fatal(err)
	}
}

func updateFixture(t *testing.T) (live, staged string) {
	t.Helper()
	root := t.TempDir()
	live, staged = filepath.Join(root, "live"), filepath.Join(root, "staged")
	for name, value := range map[string]string{live: "old", staged: "new"} {
		if err := os.Mkdir(name, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(name, "version"), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return live, staged
}

func assertLiveVersion(t *testing.T, live, expected string) {
	t.Helper()
	version, err := os.ReadFile(filepath.Join(live, "version"))
	if err != nil || string(version) != expected {
		t.Fatalf("live application = %q, %v; want %s", version, err, expected)
	}
}

func TestHandoffCleanupReportsRetainedPayload(t *testing.T) {
	for _, platform := range []string{"windows-x64", "macos-arm64"} {
		t.Run(platform, func(t *testing.T) {
			plan := handoff{Stage: t.TempDir(), Platform: platform}
			payload := filepath.Join(plan.Stage, "unpacked")
			if err := os.Mkdir(payload, 0700); err != nil {
				t.Fatal(err)
			}
			files := map[string]string{
				filepath.Join(payload, "version"):      "candidate",
				filepath.Join(plan.Stage, "plan.json"): "{}",
				filepath.Join(plan.Stage, "ready"):     "2.0.0",
			}
			for path, content := range files {
				if err := os.WriteFile(path, []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			retained := filepath.Join(payload, "version")
			preventCleanup(t, retained)

			startupErr := errors.New("candidate failed")
			rollback := &installFailure{installationRolledBack, startupErr}
			err := finalizeHandoff(plan, rollback)
			assertCleanupResult(t, err, retained, true)
			if !errors.Is(err, startupErr) {
				t.Fatalf("cleanup result drops rollback diagnostic: %v", err)
			}
			var cleanupErr *os.PathError
			if !errors.As(err, &cleanupErr) {
				t.Fatalf("cleanup result drops filesystem error: %v", err)
			}
			for path, want := range files {
				got, err := os.ReadFile(path)
				if err != nil || string(got) != want {
					t.Fatalf("handoff file %s must remain unchanged for manual recovery: got %q, %v", path, got, err)
				}
			}
		})
	}
}

func TestSuccessfulHandoffCleansPlatformArtifacts(t *testing.T) {
	for _, platform := range []string{"windows-x64", "macos-arm64"} {
		t.Run(platform, func(t *testing.T) {
			root := t.TempDir()
			plan := handoff{
				Stage: filepath.Join(root, ".codesk-update-test"), Platform: platform,
				Archive: filepath.Join(root, "download", "CoDesk.zip"),
			}
			helper := "codesk-updater"
			if platform == "windows-x64" {
				helper += ".exe"
			}
			for _, file := range []string{
				filepath.Join(plan.Stage, helper),
				filepath.Join(plan.Stage, "unpacked", "version"),
				filepath.Join(plan.Stage, "ready"),
				filepath.Join(plan.Stage, "plan.json"),
				plan.Archive,
			} {
				if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(file, []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got := installResult(finalizeHandoff(plan, nil)); got != "installed" {
				t.Fatalf("successful cleanup reported %q", got)
			}
			if platform == "windows-x64" {
				left, err := os.ReadDir(plan.Stage)
				if err != nil || len(left) != 1 || left[0].Name() != helper {
					t.Fatalf("staged contents = %v, %v; want only the running helper", left, err)
				}
			} else if _, err := os.Stat(plan.Stage); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stage was not removed: %v", err)
			}
			if _, err := os.Stat(filepath.Dir(plan.Archive)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("download was not removed: %v", err)
			}
		})
	}
}

func TestBlockedDownloadCleanupReportsPathAndInvalidatesReady(t *testing.T) {
	root := t.TempDir()
	m := New(root, "1.0.0", false, nil)
	stage := filepath.Join(root, "download")
	if err := os.Mkdir(stage, 0700); err != nil {
		t.Fatal(err)
	}
	m.file = filepath.Join(stage, "CoDesk.zip")
	m.state.Phase = "ready"
	if err := os.WriteFile(m.file, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	preventCleanup(t, m.file)
	if err := m.SetPreview(true); err == nil || !strings.Contains(err.Error(), stage) {
		t.Fatalf("preview update with blocked cleanup returned %v", err)
	}
	snapshot := m.Snapshot()
	if snapshot.Phase != "failed" || !strings.Contains(snapshot.Message, stage) || m.preview || m.file == "" {
		t.Fatalf("blocked cleanup left state %+v (preview %v, file %q)", snapshot, m.preview, m.file)
	}
}
