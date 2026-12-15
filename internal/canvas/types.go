package canvas

import (
	"errors"

	"github.com/iiishop/CoDesk/internal/workspace"
)

var invalid = errors.New("invalid_canvas_input")

type Summary struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Revision int64  `json:"revision"`
}

type Board struct {
	Canvas   Summary   `json:"canvas"`
	Elements []Element `json:"elements"`
	CanUndo  bool      `json:"canUndo"`
	CanRedo  bool      `json:"canRedo"`
}

type Command struct {
	OpID         string    `json:"opId"`
	CanvasID     string    `json:"canvasId"`
	BaseRevision int64     `json:"baseRevision"`
	Action       string    `json:"action"`
	Title        string    `json:"title,omitempty"`
	Put          []Element `json:"put,omitempty"`
	Remove       []string  `json:"remove,omitempty"`
}

type Box struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

type Point struct {
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Pressure float64 `json:"pressure,omitempty"`
}

type Port struct {
	ID        string  `json:"id"`
	X         float64 `json:"x"`
	Y         float64 `json:"y"`
	Direction string  `json:"direction"`
}

type End struct {
	NodeID string  `json:"nodeId,omitempty"`
	PortID string  `json:"portId,omitempty"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
}

type Edge struct {
	From  End     `json:"from"`
	To    End     `json:"to"`
	Bends []Point `json:"bends"`
}

type Stroke struct {
	Width     float64 `json:"width"`
	Algorithm string  `json:"algorithm"`
	Points    []Point `json:"points"`
}

type Element struct {
	Role      string  `json:"role,omitempty"`
	Anchor    *Anchor `json:"anchor,omitempty"`
	WidgetRev int64   `json:"widgetRev,omitempty"`
	ID        string  `json:"id"`
	Kind      string  `json:"kind"`
	Bounds    Box     `json:"bounds"`
	Z         int     `json:"z"`
	ParentID  string  `json:"parentId,omitempty"`
	Label     string  `json:"label,omitempty"`
	Token     string  `json:"token,omitempty"`
	StencilID string  `json:"stencilId,omitempty"`
	Version   int     `json:"version,omitempty"`
	Ports     []Port  `json:"ports,omitempty"`
	Edge      *Edge   `json:"edge,omitempty"`
	Stroke    *Stroke `json:"stroke,omitempty"`
	Hash      string  `json:"hash,omitempty"`
	Frame     *Frame  `json:"frame,omitempty"`
	Missing   bool    `json:"missing,omitempty"`
	Hidden    bool    `json:"hidden,omitempty"`
	Stale     bool    `json:"stale,omitempty"`
}

type TextRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type Hit struct {
	ElementKey  string        `json:"elementKey"`
	EntityRef   workspace.Ref `json:"entityRef"`
	Role        string        `json:"role"`
	LocalBounds Box           `json:"localBounds"`
	Rects       []Box         `json:"rects"`
	Z           int           `json:"z"`
	Clip        Box           `json:"clip"`
	Excerpt     string        `json:"excerpt"`
	TextRange   *TextRange    `json:"textRange,omitempty"`
}

type Frame struct {
	Mode       string        `json:"mode"`
	Source     workspace.Ref `json:"source"`
	Viewport   Box           `json:"viewport"`
	Scroll     float64       `json:"scroll"`
	LayoutRev  string        `json:"layoutRev"`
	ThemeRev   string        `json:"themeRev"`
	PixelRatio float64       `json:"pixelRatio"`
	Hits       []Hit         `json:"hits"`
}

type Asset struct {
	Hash  string `json:"hash"`
	Mime  string `json:"mime"`
	W     int    `json:"w"`
	H     int    `json:"h"`
	Bytes int    `json:"bytes"`
}
