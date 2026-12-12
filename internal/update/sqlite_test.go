package update

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/iiishop/CoDesk/internal/canvas"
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
			boards, err := canvas.New(ctx, db, data)
			if err != nil {
				t.Fatal(err)
			}
			var raw bytes.Buffer
			if err = png.Encode(&raw, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
				t.Fatal(err)
			}
			asset, err := boards.Upload("photo", 0, raw.Len(), base64.StdEncoding.EncodeToString(raw.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			var liveRaw bytes.Buffer
			if err = png.Encode(&liveRaw, image.NewRGBA(image.Rect(0, 0, 3, 2))); err != nil {
				t.Fatal(err)
			}
			liveImage, err := boards.Upload("second", 0, liveRaw.Len(), base64.StdEncoding.EncodeToString(liveRaw.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			for _, cmd := range []canvas.Command{
				{OpID: "a", CanvasID: "a", Action: "create", Title: "plan"},
				{OpID: "live", CanvasID: "a", BaseRevision: 1, Action: "edit", Put: []canvas.Element{{ID: "live", Kind: "image", Hash: liveImage.Hash, Bounds: canvas.Box{W: 3, H: 2}}}},
				{OpID: "b", CanvasID: "a", BaseRevision: 2, Action: "edit", Put: []canvas.Element{{ID: "image", Kind: "image", Hash: asset.Hash, Bounds: canvas.Box{W: 2, H: 2}}}},
				{OpID: "c", CanvasID: "a", BaseRevision: 3, Action: "undo"},
			} {
				if _, err = boards.Apply(cmd); err != nil {
					t.Fatal(err)
				}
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
				if err = os.Remove(filepath.Join(data, "canvas", asset.Hash)); err != nil {
					return err
				}
				if err = os.Remove(filepath.Join(data, "canvas", liveImage.Hash)); err != nil {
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
			boards, err = canvas.New(ctx, reopened, data)
			if err != nil {
				t.Fatal(err)
			}
			if result, err := boards.ReadImage("a", "live", true); err != nil || result != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(liveRaw.Bytes()) {
				t.Fatal("lost live asset", err)
			}
			if _, err = boards.Apply(canvas.Command{OpID: "redo", CanvasID: "a", BaseRevision: 4, Action: "redo"}); err != nil {
				t.Fatal(err)
			}
			if result, err := boards.ReadImage("a", "image", true); err != nil || result != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(raw.Bytes()) {
				t.Fatal("lost history asset", err)
			}
			if got, err := reopened.Get(ctx, "fixture"); err != nil || got != "old" {
				t.Fatalf("rollback left %q in workspace (%v)", got, err)
			}
		})
	}
}
