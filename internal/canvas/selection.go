package canvas

import (
	"database/sql"

	"github.com/iiishop/CoDesk/internal/workspace"
)

type Camera struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}
type Selection struct {
	Placement    *Box    `json:"placement,omitempty"`
	Search       string  `json:"search,omitempty"`
	Version      string  `json:"version"`
	Workspace    string  `json:"workspace"`
	CanvasID     string  `json:"canvasId"`
	Epoch        string  `json:"epoch"`
	BaseRevision int64   `json:"baseRevision"`
	FrameID      string  `json:"frameId"`
	RequestID    string  `json:"requestId"`
	Intent       string  `json:"intent"`
	Question     string  `json:"question"`
	Camera       Camera  `json:"camera"`
	Path         []Point `json:"path"`
	Width        float64 `json:"width"`
	Closed       bool    `json:"closed"`
	Masks        []Box   `json:"masks"`
}
type Preview struct {
	Drawing        []DrawingPart            `json:"drawing,omitempty"`
	Evidence       *workspace.AgentEvidence `json:"evidence,omitempty"`
	Region         *Box                     `json:"region,omitempty"`
	HostEpoch      string                   `json:"hostEpoch"`
	Question       string                   `json:"question"`
	QuestionDigest string                   `json:"questionDigest"`
	CropDigest     string                   `json:"cropDigest"`
	Ticket         string                   `json:"ticket"`
	State          string                   `json:"state"`
	Message        string                   `json:"message"`
	Model          string                   `json:"model"`
	Provider       string                   `json:"provider"`
	BaseURL        string                   `json:"baseUrl"`
	Vision         bool                     `json:"vision"`
	Candidates     []Hit                    `json:"candidates"`
	Paths          [][]Point                `json:"paths"`
	Crop           Box                      `json:"crop"`
	PNG            string                   `json:"png"`
}

var unit = Box{0, 0, 1, 1}

func local(p Point, b Box) Point { return Point{(p.X - b.X) / b.W, (p.Y - b.Y) / b.H, 0} }
func project(b, r Box) Box       { return Box{b.X + b.W*r.X, b.Y + b.H*r.Y, b.W * r.W, b.H * r.H} }
func normalized(b, r Box) Box    { return Box{(r.X - b.X) / b.W, (r.Y - b.Y) / b.H, r.W / b.W, r.H / b.H} }
func intersect(a, b Box) Box {
	x, y := max(a.X, b.X), max(a.Y, b.Y)
	return Box{x, y, min(a.X+a.W, b.X+b.W) - x, min(a.Y+a.H, b.Y+b.H) - y}
}
func expand(b Box, r float64) Box { return Box{b.X - r, b.Y - r, b.W + 2*r, b.H + 2*r} }

// Clip the polygon against each half-plane. Open strokes are independent
// segments: never join the portions on either side of an excursion off-frame.
func clip(path []Point, b Box, closed bool) []Point {
	for _, dist := range []func(Point) float64{
		func(p Point) float64 { return p.X - b.X }, func(p Point) float64 { return b.X + b.W - p.X },
		func(p Point) float64 { return p.Y - b.Y }, func(p Point) float64 { return b.Y + b.H - p.Y },
	} {
		if len(path) == 0 {
			return nil
		}
		out := make([]Point, 0, len(path)+2)
		prev := path[len(path)-1]
		for i, p := range path {
			a, c := dist(prev), dist(p)
			if (closed || i != 0) && (a < 0) != (c < 0) {
				t := a / (a - c)
				out = append(out, Point{prev.X + t*(p.X-prev.X), prev.Y + t*(p.Y-prev.Y), 0})
			}
			if c >= 0 {
				out = append(out, p)
			}
			prev = p
		}
		path = out
	}
	return path
}
func intersects(path []Point, b Box, closed bool, r float64) bool {
	if closed {
		poly := clip(path, b, true)
		area := 0.0
		for i, p := range poly {
			q := poly[(i+1)%len(poly)]
			area += p.X*q.Y - p.Y*q.X
		}
		return area != 0
	}
	for i := 1; i < len(path); i++ {
		if len(clip(path[i-1:i+1], expand(b, r), false)) > 0 {
			return true
		}
	}
	return false
}
func visible(parts []Box, cover Box) []Box {
	var out []Box
	for _, b := range parts {
		c := intersect(b, cover)
		if !c.valid() {
			out = append(out, b)
			continue
		}
		for _, v := range []Box{{b.X, b.Y, b.W, c.Y - b.Y}, {b.X, c.Y + c.H, b.W, b.Y + b.H - c.Y - c.H}, {b.X, c.Y, c.X - b.X, c.H}, {c.X + c.W, c.Y, b.X + b.W - c.X - c.W, c.H}} {
			if v.valid() {
				out = append(out, v)
			}
		}
	}
	return out
}

func (s *Service) resolve(q Selection, v *Preview) (Element, error) {
	if q.Version != "selection.v1" || q.Workspace != "local" || !key.MatchString(q.RequestID) || !text(q.Question, 4096) || q.BaseRevision < 1 {
		return Element{}, invalid
	}
	b, err := s.Get(q.CanvasID)
	if err != nil {
		return Element{}, err
	}
	if b.Canvas.Revision != q.BaseRevision {
		return Element{}, workspace.ErrConflict
	}
	if q.Intent != "widget" && q.Intent != "annotate" {
		return Element{}, invalid
	}
	if q.FrameID == "" && len(q.Path) == 0 {
		return s.free(q, v, nil, nil)

	}
	c := q.Camera
	if !xy(c.X, c.Y) || !(c.Zoom > 0 && c.Zoom <= 1024) || !(q.Width > 0 && q.Width <= 512) || len(q.Path) < 2 || q.Closed && len(q.Path) < 3 || len(q.Path) > 1024 || len(q.Masks) > 64 {
		return Element{}, invalid
	}
	var e Element
	var covers []Box
	for _, item := range b.Elements {
		if item.ID == q.FrameID {
			e = item
			continue
		}
		if e.ID != "" && item.Bounds.valid() && item.Stroke == nil && item.Edge == nil {
			if cover := intersect(e.Bounds, item.Bounds); cover.valid() {
				covers = append(covers, cover)
			}
		}
	}
	if q.FrameID != "" && (e.Hidden || e.Stale || e.Missing || e.Kind != "image" && e.Kind != "frame") {
		return e, invalid
	}
	path := make([]Point, len(q.Path))
	for i, p := range q.Path {
		x, y := (p.X-c.X)/c.Zoom, (p.Y-c.Y)/c.Zoom
		if !xy(x, y) {
			return e, invalid
		}
		path[i] = Point{x, y, 0}
	}
	if q.FrameID == "" {
		return s.free(q, v, path, b.Elements)
	}
	r := q.Width / (2 * c.Zoom)
	if !intersects(path, e.Bounds, q.Closed, r) {
		return e, invalid
	}
	left, top, right, bottom := 1., 1., 0., 0.
	add := func(line []Point) {
		if len(line) == 0 {
			return
		}
		for i, p := range line {
			u := local(p, e.Bounds)
			u.X = max(0, min(1, u.X))
			u.Y = max(0, min(1, u.Y))
			left = min(left, u.X)
			top = min(top, u.Y)
			right = max(right, u.X)
			bottom = max(bottom, u.Y)
			line[i] = u
		}
		v.Paths = append(v.Paths, line)
	}
	if q.Closed {
		add(clip(path, e.Bounds, true))
	} else {
		for i := 1; i < len(path); i++ {
			add(clip(path[i-1:i+1], expand(e.Bounds, r), false))
		}
		left -= r / e.Bounds.W
		top -= r / e.Bounds.H
		right += r / e.Bounds.W
		bottom += r / e.Bounds.H
	}
	v.Crop = intersect(unit, Box{left, top, right - left, bottom - top})
	if !v.Crop.valid() {
		return e, invalid
	}
	if e.Kind == "image" {
		for _, m := range q.Masks {
			if !unit.contains(m) {
				return e, invalid
			}
		}
		for _, m := range covers {
			q.Masks = append(q.Masks, normalized(e.Bounds, m))
		}
		return e, s.crop(e.Hash, v, q.Masks)
	}
	if len(q.Masks) > 0 {
		return e, invalid
	}
	f := e.Frame
	// Limit geometry work even for pathological but valid M2a indices.
	budget := 8000000
	for _, h := range f.Hits {
		// M2a may contain custom projection roles. Only disclose known fields.
		switch h.Role {
		case "title", "heading", "badge", "commitment", "status", "goal", "acceptance":
		case "paragraph":
			if h.EntityRef.Kind != "document" || h.TextRange == nil {
				continue
			}
		default:
			continue
		}
		hit := false
		for _, rect := range h.Rects {
			parts := []Box{project(e.Bounds, normalized(f.Viewport, rect))}
			hide := func(cover Box) {
				budget -= len(parts)
				if budget >= 0 {
					parts = visible(parts, cover)
				}
			}
			for _, cover := range covers {
				hide(cover)
			}
			for _, other := range f.Hits {
				if other.Z > h.Z {
					hide(project(e.Bounds, normalized(f.Viewport, other.LocalBounds)))
				}
			}
			budget -= len(parts)*len(path) + len(f.Hits) + len(covers)
			if budget < 0 {
				return e, invalid
			}
			for _, p := range parts {
				if intersects(path, p, q.Closed, r) {
					hit = true
					break
				}
			}
			if hit {
				break
			}
		}
		if hit {
			v.Candidates = append(v.Candidates, h)
		}
	}
	if len(v.Candidates) == 0 {
		return e, invalid
	}
	return e, nil
}

// The current local database owns read access; frozen frames also need a
// current revision for disclosure, even when their visual remains available.
func verify(tx *sql.Tx, q Selection, e Element) error {
	var rev int64
	if err := tx.QueryRow("SELECT revision FROM canvas WHERE id=?", q.CanvasID).Scan(&rev); err != nil {
		return err
	}
	if rev != q.BaseRevision {
		return workspace.ErrConflict
	}
	if f := e.Frame; f != nil {
		refs := map[workspace.Ref]bool{f.Source: true}
		for _, h := range f.Hits {
			refs[h.EntityRef] = true
		}
		for ref := range refs {
			n, _, _, err := source(tx, ref)
			if err != nil {
				return err
			}
			if n != ref.Revision {
				return workspace.ErrConflict
			}
		}
	}
	return nil
}
