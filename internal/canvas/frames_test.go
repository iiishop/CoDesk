package canvas

import (
	"fmt"
	"testing"

	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func projection(ref workspace.Ref, text string) Element {
	b := Box{0, 0, 4, 3}
	return Element{ID: ref.Kind, Kind: "frame", Bounds: b, Frame: &Frame{Mode: "projection", Source: ref, Viewport: b, LayoutRev: "1", ThemeRev: "v2-b", PixelRatio: 1, Hits: []Hit{{ElementKey: "row", EntityRef: ref, Role: "title", LocalBounds: b, Rects: []Box{b}, Clip: b, Excerpt: text}}}}
}

func reject(t *testing.T, s *Service, c Command) {
	t.Helper()
	if _, err := s.Apply(c); err == nil {
		t.Fatalf("accepted %s", c.OpID)
	}
}

func TestFrames(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	w := workspace.New(t.Context(), s.db)
	person, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "林"})
	must(t, err)
	other, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "白"})
	must(t, err)
	promise, err := w.SaveCommitment(workspace.CommitmentDraft{PromisorID: person.Ref.ID, PromiseeID: other.Ref.ID, Body: "交付", Status: "tentative"})
	must(t, err)
	doc, err := w.SaveDocument(workspace.DocumentDraft{Title: "日程", Markdown: "明天"})
	must(t, err)
	item, err := workitem.New(t.Context(), s.db).Save(workitem.Draft{Title: "总结", Priority: "none", Status: "todo"})
	must(t, err)
	d := projection(doc.Ref, "明天")
	d.Frame.Hits[0].TextRange = &TextRange{0, 5}
	reject(t, s, edit("split", 1, "edit", d))
	d.Frame.Hits[0].TextRange.End = 6
	apply(t, s, edit("all", 1, "edit", d, projection(person.Ref, "林"), projection(promise.Ref, "交付"), projection(item.Ref, "总结")))
	doc.Title = "新日程"
	doc, err = w.SaveDocument(doc.DocumentDraft)
	must(t, err)
	b := board(t, s)
	if !b.Elements[1].Stale || b.Elements[1].Frame.Hits[0].Excerpt != "明天" {
		t.Fatal(b)
	}
	reject(t, s, edit("stale", 2, "refresh", d))
	d = projection(doc.Ref, doc.Title)
	reject(t, s, edit("implicit", 2, "edit", d))
	apply(t, s, edit("fresh", 2, "refresh", d))
	d.Frame.Mode = "snapshot"
	d.Hash = upload(t, s).Hash
	apply(t, s, edit("freeze", 3, "freeze", d))
	d.Frame.Hits[0].Excerpt = "新"
	reject(t, s, edit("rewrite", 4, "edit", d))
	reject(t, s, edit("unfreeze", 4, "refresh", projection(doc.Ref, doc.Title)))
	must(t, w.DeleteObject(doc.Ref))
	hidden := board(t, s).Elements[1]
	if !hidden.Hidden || hidden.Frame != nil || hidden.Hash != "" {
		t.Fatal(hidden)
	}
	if _, err = s.ReadImage("a", "document", true); err == nil {
		t.Fatal("leaked snapshot")
	}
	copyImage := Element{ID: "copy", Kind: "image", Hash: d.Hash, Bounds: d.Bounds}
	reject(t, s, edit("rebind", 4, "edit", copyImage))
	upload(t, s)
	apply(t, s, edit("explicit", 4, "edit", copyImage))
}

func TestGraph(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	lane := Element{ID: "lane", Kind: "shape", Bounds: Box{0, 0, 200, 300}, StencilID: "lane", Version: 1}
	inner := lane
	inner.ID = "inner"
	inner.ParentID = "lane"
	lane.ParentID = "inner"
	reject(t, s, edit("cycle", 1, "edit", lane, inner))
	lane.ParentID = ""
	nodes := []Element{lane, inner}
	for i := range 100 {
		node := inner
		node.ID = fmt.Sprint(i)
		node.ParentID = "inner"
		node.StencilID = "role"
		node.Bounds.X = float64(i) * 210
		node.Ports = []Port{{ID: "p", X: 1, Y: 0.5, Direction: "right"}}
		nodes = append(nodes, node)
	}
	for i := range 150 {
		end := func(j int) End {
			return End{NodeID: fmt.Sprint(j % 100), PortID: "p", X: float64(j%100)*210 + 200, Y: 150}
		}
		nodes = append(nodes, Element{ID: fmt.Sprintf("e%d", i), Kind: "edge", Edge: &Edge{From: end(i), To: end(i + 1), Bends: []Point{{X: 12.25, Y: 64}}}})
	}
	apply(t, s, edit("graph", 1, "edit", nodes...))
	e := nodes[102]
	e.Edge.Bends[0].X = 96
	apply(t, s, edit("bend", 2, "edit", e))
	apply(t, s, edit("undo", 3, "undo"))
	b := board(t, s)
	count := 0
	for _, e := range b.Elements {
		if e.Edge != nil {
			count++
			if e.Edge.Bends[0].X != 12.25 {
				t.Fatal(e)
			}
		}
	}
	if count != 150 {
		t.Fatal(count)
	}
}
