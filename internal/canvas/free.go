package canvas

import (
	"github.com/iiishop/CoDesk/internal/workspace"
	"math"
	"strings"
)

type DrawingPart struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"`
	Stencil string  `json:"stencil,omitempty"`
	Label   string  `json:"label,omitempty"`
	Parent  string  `json:"parent,omitempty"`
	From    string  `json:"from,omitempty"`
	To      string  `json:"to,omitempty"`
	Bounds  Box     `json:"bounds"`
	Points  []Point `json:"points,omitempty"`
}

func extent(pts []Point, r float64) Box {
	x, y, u, v := pts[0].X, pts[0].Y, pts[0].X, pts[0].Y
	for _, p := range pts {
		x = min(x, p.X)
		y = min(y, p.Y)
		u = max(u, p.X)
		v = max(v, p.Y)
	}
	return expand(Box{x, y, u - x, v - y}, r)
}

// An absent frame is an explicit free-space request, never a fallback from
// failed frame authorization. Only selected drawing primitives can leave.
func (s *Service) free(q Selection, v *Preview, path []Point, elements []Element) (Element, error) {
	if len(q.Masks) != 0 || len(q.Search) > 256 {
		return Element{}, invalid
	}
	region := Box{0, 0, 640, 400}
	r := 0.
	if len(path) > 0 {
		r = q.Width / (2 * q.Camera.Zoom)
		region = extent(path, r)
	}
	if q.Placement != nil {
		region = *q.Placement
	}
	if !region.valid() || !xy(region.X+region.W, region.Y+region.H) {
		return Element{}, invalid
	}
	v.Crop = unit
	v.Region = &region
	byID := map[string]Element{}
	for _, e := range elements {
		byID[e.ID] = e
	}
	selected := map[string]bool{}
	budget := 8000000
	for _, e := range elements {
		if e.Hidden || e.Missing || e.Stale {
			continue
		}
		b := e.Bounds
		part := DrawingPart{ID: e.ID, Kind: e.Kind, Stencil: e.StencilID, Label: e.Label, Parent: e.ParentID}
		var points []Point
		switch e.Kind {
		case "shape", "text", "note":
		case "edge":
			a, z := e.Edge.From, e.Edge.To
			part.From = a.NodeID
			part.To = z.NodeID
			points = append([]Point{{X: a.X, Y: a.Y}}, e.Edge.Bends...)
			points = append(points, Point{X: z.X, Y: z.Y})
			b = extent(points, .5)
		case "pen", "highlighter":
			parent := byID[e.ParentID]
			if parent.Hidden || parent.Missing || parent.Stale {
				continue
			}
			b.X += parent.Bounds.X
			b.Y += parent.Bounds.Y
			pts := e.Stroke.Points
			for j := 0; j < len(pts); j += max(1, (len(pts)+31)/32) {
				points = append(points, Point{X: pts[j].X + parent.Bounds.X, Y: pts[j].Y + parent.Bounds.Y})
			}
		default:
			continue
		}
		budget -= len(path)
		if budget < 0 {
			return Element{}, invalid
		}
		if !intersects(path, b, q.Closed, r) {
			continue
		}
		if len(v.Drawing) >= 32 || len(e.Label) > 4096 || len(points) > 64 {
			return Element{}, invalid
		}
		part.Bounds = normalized(region, b)
		for _, p := range points {
			p = local(p, region)
			if math.IsInf(p.X, 0) || math.IsInf(p.Y, 0) {
				return Element{}, invalid
			}
			part.Points = append(part.Points, p)
		}
		selected[e.ID] = true
		v.Drawing = append(v.Drawing, part)
	}
	for j := range v.Drawing {
		d := &v.Drawing[j]
		for _, id := range []*string{&d.Parent, &d.From, &d.To} {
			if !selected[*id] {
				*id = ""
			}
		}
	}
	if len(v.Drawing) == 0 {
		query := strings.TrimSpace(q.Search)
		if query == "" {
			query = strings.TrimSpace(q.Question)
			if len(query) > 256 {
				query = string([]rune(query)[:64])
			}
		}
		evidence, err := workspace.New(s.ctx, s.db).AgentEvidence(query)
		if err != nil {
			return Element{}, err
		}
		v.Evidence = &evidence
	}
	return Element{Bounds: region}, nil
}
