package canvas

import (
	"crypto/rand"
	"math"

	"github.com/iiishop/CoDesk/internal/workspace"
)

type Anchor struct {
	FrameID    string        `json:"frameId"`
	Ref        workspace.Ref `json:"ref"`
	ElementKey string        `json:"elementKey"`
	Region     Box           `json:"region"`
}
type annotation struct {
	Version      string  `json:"version"`
	RequestID    string  `json:"requestId"`
	BaseRevision int64   `json:"baseRevision"`
	FrameID      string  `json:"frameId"`
	Anchor       string  `json:"anchor"`
	Shape        string  `json:"shape"`
	Text         string  `json:"text"`
	Lifetime     string  `json:"lifetime"`
	X            float64 `json:"x"`
	Y            float64 `json:"y"`
	EndX         float64 `json:"endX"`
	EndY         float64 `json:"endY"`
}

func annotations(t *turn, chosen map[string]Hit, raw string) ([]Element, error) {
	var items []annotation
	if strict(raw, &items) != nil || len(items) == 0 || len(items) > 12 {
		return nil, invalid
	}
	var out []Element
	for _, a := range items {
		if a.Version != "annotation.v1" || a.Lifetime != "temporary" || a.RequestID != t.q.RequestID || a.BaseRevision != t.q.BaseRevision || a.FrameID != t.q.FrameID || !plain(a.Text) || math.Min(a.X, a.EndX) < 0 || math.Max(a.X, a.EndX) > 1 || math.Min(a.Y, a.EndY) < 0 || math.Max(a.Y, a.EndY) > 1 {
			return nil, invalid
		}
		anchor := &Anchor{FrameID: a.FrameID, ElementKey: a.Anchor, Region: t.preview.Crop}
		if f := t.frame.Frame; f != nil {
			h, ok := chosen[a.Anchor]
			if !ok {
				return nil, invalid
			}
			anchor.Ref = h.EntityRef
			anchor.Region = normalized(f.Viewport, h.LocalBounds)
		} else if a.Anchor != "crop" {
			return nil, invalid
		}
		region := project(t.frame.Bounds, anchor.Region)
		e := Element{ID: proposalPrefix + rand.Text(), Z: min(t.frame.Z+1, 1000000), Anchor: anchor, Label: a.Text}
		switch a.Shape {
		case "box", "note":
			if a.EndX <= a.X || a.EndY <= a.Y {
				return nil, invalid
			}
			e.Bounds = project(region, Box{a.X, a.Y, a.EndX - a.X, a.EndY - a.Y})
			e.Kind = "note"
			if a.Shape == "box" {
				e.Kind = "shape"
				e.StencilID = "rect"
				e.Version = 1
			}
		case "arrow":
			if a.X == a.EndX && a.Y == a.EndY {
				return nil, invalid
			}
			e.Kind = "edge"
			e.Edge = &Edge{From: End{X: region.X + region.W*a.X, Y: region.Y + region.H*a.Y}, To: End{X: region.X + region.W*a.EndX, Y: region.Y + region.H*a.EndY}, Bends: []Point{}}
		default:
			return nil, invalid
		}
		out = append(out, e)
	}
	return out, nil
}
