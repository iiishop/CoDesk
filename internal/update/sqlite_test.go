package update

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestFailedReplacementRestoresWorkspace(t *testing.T) {
	for _, platform := range []string{"windows-x64", "macos-arm64"} {
		t.Run(platform, func(t *testing.T) {
			ctx := context.Background()
			parent := t.TempDir()
			data := t.TempDir()
			database := filepath.Join(data, store.Filename)
			db, err := store.Open(ctx, database)
			if err != nil {
				t.Fatal(err)
			}
			if err = db.Set(ctx, "fixture", "old"); err != nil {
				t.Fatal(err)
			}
			if err = db.Close(); err != nil {
				t.Fatal(err)
			}
			spec, err := portableLayout(platform)
			if err != nil {
				t.Fatal(err)
			}
			live := filepath.Join(parent, spec.root)
			staged := filepath.Join(parent, "staged")
			for _, path := range []string{live, staged} {
				if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			fail := errors.New("replacement startup failed")
			err = replaceWorkspace(ctx, live, staged, data, func(ctx context.Context) error {
				changed, err := store.Open(ctx, database)
				if err != nil {
					return err
				}
				defer changed.Close()
				if err := changed.Set(ctx, "fixture", "new"); err != nil {
					return err
				}
				return fail
			})
			if !errors.Is(err, fail) {
				t.Fatal(err)
			}
			reopened, err := store.Open(ctx, database)
			if err != nil {
				t.Fatal(err)
			}
			defer reopened.Close()
			if got, err := reopened.Get(ctx, "fixture"); err != nil || got != "old" {
				t.Fatalf("rollback left %q in workspace (%v)", got, err)
			}
		})
	}
}
