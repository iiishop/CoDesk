package canvas

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func open(t *testing.T, root string) *Service {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(root, store.Filename))
	must(t, err)
	t.Cleanup(func() { must(t, db.Close()) })
	s, err := New(t.Context(), db, root)
	must(t, err)
	return s
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func apply(t *testing.T, s *Service, c Command) {
	t.Helper()
	v, err := s.Apply(c)
	must(t, err)
	if v != c.BaseRevision+1 {
		t.Fatal(v)
	}
}

func create(id string) Command {
	return Command{OpID: "create-" + id, CanvasID: id, Action: "create", Title: "计划"}
}

func edit(id string, v int64, action string, e ...Element) Command {
	return Command{OpID: id, CanvasID: "a", BaseRevision: v, Action: action, Put: e}
}

func board(t *testing.T, s *Service) Board { t.Helper(); b, err := s.Get("a"); must(t, err); return b }

func TestHistory(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	apply(t, s, create("a"))
	apply(t, s, create("b"))
	l, err := s.List()
	must(t, err)
	if len(l) != 2 {
		t.Fatal(l)
	}
	e := Element{ID: "x", Kind: "note", Label: "周一", Bounds: Box{1, 2, 100, 80}}
	put := edit("p", 1, "edit", e)
	apply(t, s, put)
	apply(t, s, put)
	e.Label = "周二"
	for _, c := range []Command{edit("p", 1, "edit", e), edit("bad", 1, "edit", e), edit("bad", 2, "redo")} {
		if _, err = s.Apply(c); err == nil {
			t.Fatal(c)
		}
	}
	apply(t, s, edit("q", 2, "edit", e))
	apply(t, s, edit("u", 3, "undo"))
	apply(t, s, put)
	must(t, s.db.Close())
	s = open(t, root)
	b := board(t, s)
	if b.Canvas.Revision != 4 || !b.CanRedo || b.Elements[0].Label != "周一" {
		t.Fatal(b)
	}
	apply(t, s, edit("r", 4, "redo"))
	if board(t, s).Elements[0].Label != "周二" {
		t.Fatal("redo")
	}
	rename := edit("name", 5, "rename")
	rename.Title = "日程"
	apply(t, s, rename)
	if board(t, s).Canvas.Title != "日程" {
		t.Fatal("rename")
	}
	apply(t, s, edit("del", 6, "delete"))
	apply(t, s, create("a"))
	if _, err = s.Get("a"); err == nil {
		t.Fatal("resurrected")
	}
}

func picture(t *testing.T) []byte {
	var b bytes.Buffer
	must(t, png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 4, 3))))
	return b.Bytes()
}

func upload(t *testing.T, s *Service) Asset {
	b := picture(t)
	a, err := s.Upload("file", 0, len(b), base64.StdEncoding.EncodeToString(b))
	must(t, err)
	if len(a.Hash) != 64 || a.W != 4 || a.H != 3 {
		t.Fatal(a)
	}
	return a
}

func TestImageHistory(t *testing.T) {
	s := open(t, t.TempDir())
	a := upload(t, s)
	if upload(t, s) != a {
		t.Fatal("hash changed")
	}
	apply(t, s, create("a"))
	e := Element{ID: "first", Kind: "image", Hash: a.Hash, Bounds: Box{0, 0, 4, 3}}
	f := e
	f.ID = "second"
	apply(t, s, edit("put", 1, "edit", e, f))
	del := edit("del", 2, "edit")
	del.Remove = []string{e.ID, f.ID}
	apply(t, s, del)
	apply(t, s, edit("undo", 3, "undo"))
	for _, id := range del.Remove {
		raw, err := s.ReadImage("a", id, true)
		must(t, err)
		if raw != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(picture(t)) {
			t.Fatal("lost original")
		}
	}
}

func TestImportRecovery(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	b := picture(t)
	send := func(offset int, data []byte) (Asset, error) {
		return s.Upload("file", offset, len(b), base64.StdEncoding.EncodeToString(data))
	}
	if a, err := send(0, b[:6]); err != nil || a.Hash != "" {
		t.Fatal(a, err)
	}
	if _, err := send(7, b[6:]); err == nil {
		t.Fatal("gap")
	}
	must(t, s.db.Close())
	s = open(t, root)
	if _, err := send(6, b[6:]); err == nil {
		t.Fatal("accepted interrupted upload")
	}
	if _, err := send(0, make([]byte, len(b))); err == nil {
		t.Fatal("accepted junk")
	}
	if _, err := send(0, b[:6]); err != nil {
		t.Fatal(err)
	}
	a, err := send(6, b[6:])
	must(t, err)
	apply(t, s, create("a"))
	e := Element{ID: "x", Kind: "image", Bounds: Box{0, 0, 4, 3}, Hash: a.Hash}
	apply(t, s, edit("put", 1, "edit", e))
	path := filepath.Join(s.root, a.Hash)
	must(t, os.Remove(path+".thumb"))
	if data, err := s.ReadImage("a", "x", false); err != nil || !strings.HasPrefix(data, "data:image/png;base64,") {
		t.Fatal(err)
	}
	must(t, os.Remove(path))
	must(t, s.db.Close())
	s = open(t, root)
	if !board(t, s).Elements[0].Missing {
		t.Fatal("no placeholder")
	}
	upload(t, s)
	if board(t, s).Elements[0].Missing {
		t.Fatal("not repaired")
	}
	apply(t, s, edit("undo", 2, "undo"))
	apply(t, s, edit("fork", 3, "edit", Element{ID: "n", Kind: "note", Bounds: e.Bounds}))
	if board(t, s).CanRedo {
		t.Fatal("retained future")
	}
	must(t, s.db.Close())
	s = open(t, root)
	_, err = os.Stat(path)
	must(t, err)
	_, err = s.db.Exec("UPDATE asset SET collect_after=1 WHERE collect_after IS NOT NULL")
	must(t, err)
	must(t, s.db.Close())
	s = open(t, root)
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("not collected", err)
	}
}

func TestGCWithOtherCanvasAndConcurrentRetries(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	a := upload(t, s)
	e := Element{ID: "x", Kind: "image", Bounds: Box{0, 0, 4, 3}, Hash: a.Hash}
	apply(t, s, create("a"))
	apply(t, s, create("b"))
	c := edit("put", 1, "edit", e)
	errs := make(chan error, 16)
	for range 16 {
		go func() { _, err := s.Apply(c); errs <- err }()
	}
	for range 16 {
		must(t, <-errs)
	}
	c.CanvasID = "b"
	c.OpID = "more"
	apply(t, s, c)
	apply(t, s, edit("delete", 2, "delete"))
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM asset_ref WHERE hash=?", a.Hash).Scan(&n))
	if n != 1 {
		t.Fatal(n)
	}
	_, err := s.db.Exec("UPDATE asset SET collect_after=1")
	must(t, err)
	must(t, s.db.Close())
	s = open(t, root)
	if _, err = s.ReadImage("b", "x", true); err != nil {
		t.Fatal(err)
	}
	c = edit("last", 2, "delete")
	c.CanvasID = "b"
	apply(t, s, c)
	must(t, s.db.QueryRow("SELECT count(*) FROM asset WHERE collect_after>unixepoch()").Scan(&n))
	if n != 1 {
		t.Fatal("last release not queued")
	}
}

func TestAbortedPublication(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	b := picture(t)
	hash := digest(b)
	path := filepath.Join(s.root, hash)
	must(t, os.Mkdir(path+".thumb", 0700))
	if _, err := s.Upload("x", 0, len(b), base64.StdEncoding.EncodeToString(b)); err == nil {
		t.Fatal("publish succeeded")
	}
	must(t, os.Remove(path+".thumb"))
	must(t, os.WriteFile(filepath.Join(s.root, ".upload-crash"), b, 0600))
	must(t, s.db.Close())
	s = open(t, root)
	if _, err := os.Stat(filepath.Join(s.root, ".upload-crash")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM asset WHERE collect_after>unixepoch() AND state='missing'").Scan(&n))
	if n != 1 {
		t.Fatal("orphan not queued")
	}
	upload(t, s)
	apply(t, s, create("a"))
	_, err := s.db.Exec("CREATE TRIGGER abort_op BEFORE INSERT ON canvas_op BEGIN SELECT RAISE(ABORT,'simulated failure'); END")
	must(t, err)
	c := edit("save", 1, "edit", Element{ID: "x", Kind: "image", Hash: hash, Bounds: Box{0, 0, 4, 3}})
	reject(t, s, c)
	if b := board(t, s); b.CanUndo || len(b.Elements) != 0 || b.Canvas.Revision != 1 {
		t.Fatal(b)
	}
	_, err = s.db.Exec("DROP TRIGGER abort_op")
	must(t, err)
	apply(t, s, c)
}

func TestImageLimits(t *testing.T) {
	s := open(t, t.TempDir())
	var b bytes.Buffer
	must(t, jpeg.Encode(&b, image.NewRGBA(image.Rect(0, 0, 1024, 4)), nil))
	a, err := s.Upload("x", 0, b.Len(), base64.StdEncoding.EncodeToString(b.Bytes()))
	must(t, err)
	if a.Mime != "image/jpeg" || a.W != 1024 {
		t.Fatal(a)
	}
	thumb, err := readFile(filepath.Join(s.root, a.Hash+".thumb"))
	must(t, err)
	config, err := png.DecodeConfig(bytes.NewReader(thumb))
	must(t, err)
	if config.Width != 512 || config.Height != 2 {
		t.Fatal(config)
	}
	if _, err = s.Upload("x", 0, maxBytes+1, "AA=="); err == nil {
		t.Fatal("oversize")
	}
	for _, dims := range [][2]uint32{{8193, 1}, {8192, 2049}} {
		raw := picture(t)
		binary.BigEndian.PutUint32(raw[16:], dims[0])
		binary.BigEndian.PutUint32(raw[20:], dims[1])
		binary.BigEndian.PutUint32(raw[29:], crc32.ChecksumIEEE(raw[12:29]))
		if _, _, err = decode(raw); err == nil || !strings.Contains(err.Error(), "budget") {
			t.Fatal(err)
		}
	}
}

func TestStrokeBindingAndDetach(t *testing.T) {
	s := open(t, t.TempDir())
	apply(t, s, create("a"))
	img := Element{ID: "img", Kind: "image", Hash: upload(t, s).Hash, Bounds: Box{30, 40, 200, 100}, Ports: []Port{{"out", 1, 0.5, "right"}}}
	ink := Element{ID: "ink", Kind: "highlighter", Bounds: Box{1, 2, 3, 4}, Token: "sun", ParentID: "img", Stroke: &Stroke{Width: 4, Algorithm: "perfect-freehand@1.2.2", Points: []Point{{1, 2, 0.25}}}}
	line := Element{ID: "line", Kind: "edge", Edge: &Edge{From: End{"img", "out", 230, 90}, To: End{X: 400, Y: 100}, Bends: []Point{{400, 90, 0}}}}
	world := ink
	world.ID = "world"
	world.Kind = "pen"
	world.ParentID = ""
	apply(t, s, edit("draw", 1, "edit", img, ink, world, line))
	img.Bounds.X += 30
	reject(t, s, edit("miss", 2, "edit", img))
	line.Edge.From.X += 30
	apply(t, s, edit("move", 2, "edit", img, line))
	line.Edge.From.NodeID = ""
	line.Edge.From.PortID = ""
	img.Ports = nil
	apply(t, s, edit("detach", 3, "edit", img, line))
	apply(t, s, edit("restore", 4, "undo"))
	b := board(t, s)
	if b.Elements[1].ParentID != "img" || b.Elements[1].Stroke.Points[0].Pressure != 0.25 || b.Elements[2].Edge.From.NodeID != "img" || b.Elements[3].ParentID != "" {
		t.Fatal(b)
	}
}

func TestCollectionFailurePreservesQueue(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	a := upload(t, s)
	_, err := s.db.Exec("UPDATE asset SET collect_after=1")
	must(t, err)
	path := filepath.Join(s.root, a.Hash+".thumb")
	must(t, os.Remove(path))
	must(t, os.Mkdir(path, 0700))
	must(t, os.WriteFile(filepath.Join(path, "blocked"), []byte("blocked"), 0600))
	if err = s.transaction(s.collect); err == nil {
		t.Fatal("failed removal ignored")
	}
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM asset WHERE collect_after=1").Scan(&n))
	if n != 1 {
		t.Fatal("lost queue")
	}
	must(t, os.RemoveAll(path))
	must(t, s.db.Close())
	s = open(t, root)
	must(t, s.db.QueryRow("SELECT count(*) FROM asset").Scan(&n))
	if n != 0 {
		t.Fatal("did not resume")
	}
}

func TestAtomicFirstElements(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	c := create("a")
	c.Put = []Element{{ID: "x", Kind: "note", Label: "合成节点", Bounds: Box{1, 2, 100, 80}}}
	_, err := s.db.Exec("CREATE TEMP TRIGGER stop_first BEFORE INSERT ON canvas_element BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END")
	must(t, err)
	if _, err = s.Apply(c); err == nil || !strings.Contains(err.Error(), "synthetic interruption") {
		t.Fatalf("did not reach element insert: %v", err)
	}
	var rows int
	must(t, s.db.QueryRow("SELECT (SELECT count(*) FROM canvas)+(SELECT count(*) FROM canvas_history)+(SELECT count(*) FROM canvas_op)").Scan(&rows))
	if rows != 0 {
		t.Fatal("partial commit", rows)
	}
	_, err = s.db.Exec("DROP TRIGGER stop_first")
	must(t, err)
	apply(t, s, c)
	apply(t, s, c)
	if b := board(t, s); len(b.Elements) != 1 || !b.CanUndo || b.Canvas.Revision != 1 {
		t.Fatal(b)
	}
	apply(t, s, edit("undo", 1, "undo"))
	if b := board(t, s); len(b.Elements) != 0 || !b.CanRedo {
		t.Fatal(b)
	}
	apply(t, s, edit("redo", 2, "redo"))
	if b := board(t, s); len(b.Elements) != 1 || b.Elements[0].Label != "合成节点" {
		t.Fatal(b)
	}
}
