package canvas

import (
	"database/sql"
	"math"
	"strings"
	"unicode/utf8"
)

func text(s string, n int) bool {
	return strings.TrimSpace(s) != "" && len(s) <= n && !strings.ContainsRune(s, 0) && utf8.ValidString(s)
}

func xy(x, y float64) bool { return math.Abs(x) <= 1e9 && math.Abs(y) <= 1e9 }

func (b Box) valid() bool { return xy(b.X, b.Y) && xy(b.W, b.H) && b.W > 0 && b.H > 0 }

func (b Box) contains(r Box) bool {
	return r.valid() && r.X >= b.X && r.Y >= b.Y && r.X+r.W <= b.X+b.W+1e-6 && r.Y+r.H <= b.Y+b.H+1e-6
}

func validate(tx *sql.Tx, action string, old, e Element) error {
	if (e.Kind == "widget") != (e.WidgetRev > 0) || e.WidgetRev < 0 {
		return invalid
	}
	if !key.MatchString(e.ID) || e.Hidden || e.Missing || e.Stale || old.ID != "" && old.Kind != e.Kind || e.Z < -1000000 || e.Z > 1000000 {
		return invalid
	}
	if e.Role != "" && (e.Kind != "shape" || !text(e.Role, 4096)) || e.Label != "" && !text(e.Label, 65536) || e.Token != "" && !text(e.Token, 64) || len(e.Ports) > 64 {
		return invalid
	}
	if (e.Kind == "edge") != (e.Edge != nil) || (e.Kind == "frame") != (e.Frame != nil) || (e.Kind == "pen" || e.Kind == "highlighter") != (e.Stroke != nil) {
		return invalid
	}
	if e.Kind != "shape" && (e.StencilID != "" || e.Version != 0) || e.Kind != "frame" && action != "edit" {
		return invalid
	}
	if e.Kind != "edge" && !e.Bounds.valid() || e.Kind == "edge" && e.Bounds != (Box{}) && !e.Bounds.valid() {
		return invalid
	}
	var a Asset
	if e.Hash != "" {
		if e.Kind != "image" && e.Kind != "frame" || !hashKey.MatchString(e.Hash) {
			return invalid
		}
		var restricted bool
		if err := tx.QueryRow("SELECT w,h,snapshot_only FROM asset WHERE hash=? AND state='ready'", e.Hash).Scan(&a.W, &a.H, &restricted); err != nil {
			return err
		}
		// A hash learned before a source disappeared is not permission to
		// reattach the snapshot as an unrelated image or under another source.
		if restricted && old.Hash != e.Hash {
			return invalid
		}
	}
	ports := map[string]bool{}
	for _, p := range e.Ports {
		if !key.MatchString(p.ID) || ports[p.ID] || p.X < 0 || p.X > 1 || p.Y < 0 || p.Y > 1 {
			return invalid
		}
		ports[p.ID] = true
		switch p.Direction {
		case "left", "right", "top", "bottom":
		default:
			return invalid
		}
	}
	switch e.Kind {
	case "frame":
		return frameChange(tx, action, old, e, a)
	case "image":
		if e.Hash == "" {
			return invalid
		}
	case "widget", "note", "text":
	case "shape":
		if e.Version != 1 {
			return invalid
		}
		switch e.StencilID {
		case "rect", "rounded", "diamond", "step", "role", "team", "document", "group", "lane", "service", "database", "queue":
		default:
			return invalid
		}
	case "edge":
		if len(e.Ports) != 0 || len(e.Edge.Bends) > 512 {
			return invalid
		}
		for _, p := range e.Edge.Bends {
			if !xy(p.X, p.Y) {
				return invalid
			}
		}
	case "pen", "highlighter":
		s := e.Stroke
		if len(e.Ports) != 0 || s.Width <= 0 || s.Width > 512 || s.Algorithm != "perfect-freehand@1.2.2" || len(s.Points) == 0 || len(s.Points) > 100000 {
			return invalid
		}
		for _, p := range s.Points {
			if !xy(p.X, p.Y) || p.Pressure < 0 || p.Pressure > 1 {
				return invalid
			}
		}
	default:
		return invalid
	}
	return nil
}

// Attached ends carry the resolved world point too, so removing a port can
// detach it without losing its position. UI sends moved subtrees as one edit.
func (all scene) check() error {
	for _, e := range all {
		parent := e.ParentID
		for depth := 0; parent != ""; depth++ {
			p, ok := all[parent]
			if !ok || depth >= 64 {
				return invalid
			}
			group := p.Kind == "shape" && (p.StencilID == "lane" || p.StencilID == "group")
			if !group && !(depth == 0 && e.Stroke != nil && (p.Kind == "frame" || p.Kind == "image")) {
				return invalid
			}
			parent = p.ParentID
		}
		if e.Edge == nil {
			continue
		}
		for _, end := range []End{e.Edge.From, e.Edge.To} {
			if !xy(end.X, end.Y) {
				return invalid
			}
			if end.NodeID == "" && end.PortID == "" {
				continue
			}
			node := all[end.NodeID]
			b := node.Bounds
			found := false
			for _, p := range node.Ports {
				if p.ID == end.PortID && math.Abs(b.X+b.W*p.X-end.X) <= 1e-6 && math.Abs(b.Y+b.H*p.Y-end.Y) <= 1e-6 {
					found = true
					break
				}
			}
			if !found {
				return invalid
			}
		}
	}
	return nil
}
