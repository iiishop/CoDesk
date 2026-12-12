package canvas

import (
	"database/sql"
	"errors"
	"math"
	"reflect"
	"strings"

	"github.com/iiishop/CoDesk/internal/workspace"
)

// Only local business fields are eligible. Never index connector payloads.
func source(tx *sql.Tx, r workspace.Ref) (int64, string, string, error) {
	var q string
	switch r.Kind {
	case "entity":
		q = "SELECT revision,name,kind FROM entity WHERE id=? AND deleted=0 AND redirect_to IS NULL"
	case "commitment":
		q = "SELECT revision,body,status FROM commitment WHERE id=? AND deleted=0"
	case "work_item":
		q = "SELECT revision,title,goal||char(10)||acceptance FROM work_item WHERE id=? AND deleted=0"
	case "document":
		q = "SELECT d.revision,r.title,r.markdown FROM document d JOIN document_revision r ON r.document_id=d.id AND r.revision=d.revision WHERE d.id=? AND d.deleted=0"
	default:
		return 0, "", "", invalid
	}
	var rev int64
	var title, text string
	err := tx.QueryRow(q, r.ID).Scan(&rev, &title, &text)
	return rev, title, text, err
}

func inspect(tx *sql.Tx, e *Element) error {
	if e.Frame != nil {
		refs := map[workspace.Ref]bool{e.Frame.Source: true}
		for _, h := range e.Frame.Hits {
			refs[h.EntityRef] = true
		}
		for r := range refs {
			rev, _, _, err := source(tx, r)
			if errors.Is(err, sql.ErrNoRows) {
				*e = Element{ID: e.ID, Kind: e.Kind, Bounds: e.Bounds, Z: e.Z, ParentID: e.ParentID, Hidden: true}
				return nil
			}
			if err != nil {
				return err
			}
			if rev != r.Revision && e.Frame.Mode == "projection" {
				e.Stale = true
			}
		}
	}
	if e.Hash != "" {
		return tx.QueryRow("SELECT state!='ready' FROM asset WHERE hash=?", e.Hash).Scan(&e.Missing)
	}
	return nil
}

func frameChange(tx *sql.Tx, action string, old, e Element, a Asset) error {
	f := e.Frame
	if f == nil || f.Mode != "projection" && f.Mode != "snapshot" || (f.Mode == "snapshot") != (e.Hash != "") {
		return invalid
	}
	if old.ID != "" {
		if old.Frame == nil {
			return invalid
		}
		before := old.Frame
		switch action {
		case "edit":
			if old.Hash != e.Hash || !reflect.DeepEqual(before, f) {
				return invalid
			}
			return nil
		case "refresh", "freeze":
			if before.Mode != "projection" || before.Source.ID != f.Source.ID || before.Source.Kind != f.Source.Kind || (action == "freeze") != (f.Mode == "snapshot") {
				return invalid
			}
			if action == "freeze" {
				frozen := *before
				frozen.Mode = "snapshot"
				frozen.PixelRatio = f.PixelRatio
				if !reflect.DeepEqual(frozen, *f) {
					return invalid
				}
			}
		}
	} else if action != "edit" {
		return invalid
	}
	v := f.Viewport
	if !v.valid() || v.X != 0 || v.Y != 0 || !key.MatchString(f.LayoutRev) || !key.MatchString(f.ThemeRev) || f.Scroll < 0 || f.Scroll > 1e9 || f.PixelRatio <= 0 || f.PixelRatio > 8 || len(f.Hits) == 0 || len(f.Hits) > 2048 {
		return invalid
	}
	if f.Mode == "snapshot" && (math.Abs(v.W*f.PixelRatio-float64(a.W)) > 0.5 || math.Abs(v.H*f.PixelRatio-float64(a.H)) > 0.5) {
		return invalid
	}
	rev, _, _, err := source(tx, f.Source)
	if err != nil {
		return err
	}
	if rev != f.Source.Revision {
		return workspace.ErrConflict
	}
	keys := map[string]bool{}
	type content struct{ title, body string }
	cache := map[workspace.Ref]content{}
	for _, h := range f.Hits {
		if !text(h.ElementKey, 256) || keys[h.ElementKey] || !text(h.Role, 64) || !text(h.Excerpt, 65536) || !v.contains(h.Clip) || !h.Clip.contains(h.LocalBounds) || len(h.Rects) == 0 || len(h.Rects) > 512 {
			return invalid
		}
		keys[h.ElementKey] = true
		for _, r := range h.Rects {
			if !h.LocalBounds.contains(r) {
				return invalid
			}
		}
		ref := h.EntityRef
		value, ok := cache[ref]
		if !ok {
			rev, title, body, err := source(tx, ref)
			if err != nil {
				return err
			}
			if rev != ref.Revision {
				return workspace.ErrConflict
			}
			value = content{title, body}
			cache[ref] = value
		}
		if r := h.TextRange; r != nil {
			if ref.Kind != "document" || r.Start < 0 || r.End <= r.Start || r.End > len(value.body) || value.body[r.Start:r.End] != h.Excerpt {
				return invalid
			}
		} else if !strings.Contains(value.title, h.Excerpt) && (ref.Kind == "document" || !strings.Contains(value.body, h.Excerpt)) {
			return invalid
		}
	}
	return nil
}
