package canvas

import (
	"bytes"
	"encoding/base64"
	"image/png"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/workspace"
)

func selected(t *testing.T, s *Service) Selection {
	epoch, err := s.Activate("a")
	must(t, err)
	return Selection{Version: "selection.v1", Workspace: "local", CanvasID: "a", Epoch: epoch, BaseRevision: 2, FrameID: "entity", RequestID: "ask", Intent: "annotate", Question: "请标出风险", Camera: Camera{10, 20, 2}, Width: 1, Closed: true, Path: []Point{{8, 18, 0}, {14, 18, 0}, {14, 24, 0}, {8, 24, 0}}}
}
func TestSelection(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	w := workspace.New(t.Context(), s.db)
	x, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "甲"})
	must(t, err)
	e := projection(x.Ref, "甲")
	h := e.Frame.Hits[0]
	h.ElementKey = "second"
	e.Frame.Hits = append(e.Frame.Hits, h)
	apply(t, s, edit("frame", 1, "edit", e))
	q := selected(t, s)
	v, err := s.Prepare(q)
	must(t, err)
	if len(v.Candidates) != 2 || v.State != "needs_model" {
		t.Fatal(v)
	}
	q.Closed = false
	q.Path = []Point{{8, 21, 0}, {15, 21, 0}}
	e.Frame.Hits[1].Z = 2
	apply(t, s, edit("cover", 2, "refresh", e))
	q.BaseRevision++
	v, err = s.Prepare(q)
	must(t, err)
	if len(v.Candidates) != 1 || v.Candidates[0].ElementKey != "second" {
		t.Fatal(v)
	}
	q.Path = []Point{{8, 30, 0}, {16, 30, 0}}
	if _, err = s.Prepare(q); err == nil {
		t.Fatal("miss")
	}
	must(t, w.DeleteObject(x.Ref))
	q.Path = []Point{{8, 21, 0}, {15, 21, 0}}
	if _, err = s.Prepare(q); err == nil {
		t.Fatal("revoked")
	}
}
func TestCrop(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	apply(t, s, edit("image", 1, "edit", Element{Kind: "image", ID: "entity", Bounds: Box{0, 0, 4, 3}, Hash: upload(t, s).Hash}))
	q := selected(t, s)
	q.Masks = []Box{{0, 0, .25, .33}}
	v, err := s.Prepare(q)
	must(t, err)
	b, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(v.PNG, "data:image/png;base64,"))
	must(t, err)
	im, err := png.Decode(bytes.NewReader(b))
	must(t, err)
	_, _, _, a := im.At(0, 0).RGBA()
	_, _, _, other := im.At(1, 1).RGBA()
	if im.Bounds().Dx() != 2 || im.Bounds().Dy() != 2 || a != 65535 || other != 0 || v.Vision {
		t.Fatal("crop", v)
	}
}
func TestOrientationAndSplit(t *testing.T) {
	// JPEG APP1, little-endian IFD0, orientation 6.
	data := []byte{255, 216, 255, 225, 0, 30, 'E', 'x', 'i', 'f', 0, 0, 'I', 'I', 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0}
	dir, err := orientation(data)
	must(t, err)
	x, y := originalPixel(0, 0, 4, 3, dir)
	if dir != 6 || x != 0 || y != 2 {
		t.Fatal(dir, x, y)
	}
	for _, d := range []int{1, 2, 3, 4, 5, 6, 7, 8} {
		w, h := 4, 3
		if d > 4 {
			w, h = h, w
		}
		seen := map[[2]int]bool{}
		for x := range w {
			for y := range h {
				u, v := originalPixel(x, y, 4, 3, d)
				if u < 0 || u >= 4 || v < 0 || v >= 3 {
					t.Fatal(d)
				}
				seen[[2]int{u, v}] = true
			}
		}
		if len(seen) != 12 {
			t.Fatal("not bijective")
		}
	}
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	first := Element{ID: "entity", Kind: "image", Hash: upload(t, s).Hash, Bounds: Box{0, 0, 4, 3}}
	next := first
	next.ID = "other"
	next.Bounds.X = 4
	apply(t, s, edit("both", 1, "edit", first, next))
	q := selected(t, s)
	q.Path = []Point{{14, 18, 0}, {22, 18, 0}, {22, 28, 0}, {14, 28, 0}}
	a, err := s.Prepare(q)
	must(t, err)
	q.FrameID = "other"
	b, err := s.Prepare(q)
	must(t, err)
	if a.Crop != (Box{.5, 0, .5, 1}) || b.Crop != (Box{0, 0, .5, 1}) {
		t.Fatal(a.Crop, b.Crop)
	}
}

func TestUnknownRoleNeverLeavesProjection(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	p, err := workspace.New(t.Context(), s.db).SaveEntity(workspace.EntityDraft{Kind: "person", Name: "甲"})
	must(t, err)
	e := projection(p.Ref, p.Name)
	e.Frame.Hits[0].Role = "custom_secret"
	apply(t, s, edit("custom", 1, "edit", e))
	if _, err = s.Prepare(selected(t, s)); err == nil {
		t.Fatal("unknown semantic field")
	}
}

func TestFreeSelection(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	apply(t, s, edit("draw", 1, "edit", Element{ID: "memo", Kind: "note", Label: "跟进", Bounds: Box{0, 0, 1, 1}}))
	q := selected(t, s)
	q.FrameID = ""
	v, e := s.Prepare(q)
	must(t, e)
	if !v.Crop.valid() {
		t.Fatal("missing free region")
	}
	q.Path = nil
	v, e = s.Prepare(q)
	must(t, e)
	if !v.Crop.valid() {
		t.Fatal("blank")
	}
}
