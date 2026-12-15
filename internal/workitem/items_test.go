package workitem

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"slices"
	"testing"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func TestOffline(t *testing.T) {
	ctx := t.Context()
	check := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	db, e := store.Open(ctx, ":memory:")
	check(e)
	defer func() { check(db.Close()) }()
	w := workspace.New(ctx, db)
	s := New(ctx, db)
	a, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "A"})
	check(e)
	b, e := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "B"})
	check(e)
	p, e := w.SaveCommitment(workspace.CommitmentDraft{PromisorID: a.Ref.ID, PromiseeID: b.Ref.ID, Status: "agreed", Body: "promise"})
	check(e)
	d := Draft{Title: "机器人上线", Status: "todo", Priority: "high", OwnerID: a.Ref.ID}
	for _, bad := range []Draft{{Title: " ", Status: "todo", Priority: "high"}, {Title: "a", Status: "bad", Priority: "high"}, {Title: "a", Status: "done", Priority: "bad"}, {Title: "a", Status: "done", Priority: "low", OwnerID: "missing"}} {
		if _, e = s.Save(bad); e == nil {
			t.Fatal(bad)
		}
	}
	x, e := s.Save(d)
	check(e)
	d.Title = "next"
	d.BlockedBy = []workspace.Ref{x.Ref}
	y, e := s.Save(d)
	check(e)
	d.BlockedBy = []workspace.Ref{y.Ref}
	z, e := s.Save(d)
	check(e)
	x.BlockedBy = []workspace.Ref{z.Ref}
	if _, e = s.Save(x.Draft); e == nil {
		t.Fatal("cycle")
	}
	x, e = s.Get(x.Ref.ID)
	check(e)
	if len(x.BlockedBy) != 0 || len(x.Blocks) != 1 || x.Blocks[0] != y.Ref {
		t.Fatal(x)
	}
	_, e = w.LinkObjects(workspace.LinkDraft{Source: p.Ref, Target: x.Ref, Role: "related"})
	check(e)
	for _, r := range []workspace.Ref{x.Ref, p.Ref} {
		l, e := w.ListLinks(r.Kind, r.ID)
		check(e)
		if len(l) != 1 {
			t.Fatal(l)
		}
	}
	hits := func(q string, n int) {
		h, e := w.Search(q)
		check(e)
		if len(h) != n {
			t.Fatal(q, h)
		}
	}
	hits("机器人", 1)
	x.Status = "done"
	x.Title = "changed"
	old := x
	x, e = s.Save(x.Draft)
	check(e)
	if _, e = s.Save(old.Draft); !errors.Is(e, workspace.ErrConflict) {
		t.Fatal(e)
	}
	got, e := w.GetCommitment(p.Ref.ID)
	check(e)
	if got.Status != "agreed" || got.Ref != p.Ref {
		t.Fatal(got)
	}
	hits("机器人", 0)
	hits("changed", 1)
	x.Status = "cancelled"
	x, e = s.Save(x.Draft)
	check(e)
	clean := func() {
		var n int
		check(db.QueryRow("SELECT count(*) FROM business_fts WHERE id=?", x.Ref.ID).Scan(&n))
		if n != 0 {
			t.Fatal(n)
		}
		check(w.RebuildSearch())
		hits("changed", 0)
	}
	clean()
	x.Status = "todo"
	x, e = s.Save(x.Draft)
	check(e)
	hits("changed", 1)
	check(w.DeleteObject(x.Ref))
	clean()
	items, e := s.List()
	check(e)
	if len(items) != 2 {
		t.Fatal(items)
	}
	l, e := w.ListLinks(p.Ref.Kind, p.Ref.ID)
	check(e)
	if len(l) != 0 {
		t.Fatal(l)
	}
}

// Exercise database/sql's implicit close at EOF and explicit close on scan failure.
type failingConnector struct {
	driver.Connector
	scanFailure bool
	closeErr    error
}

func (c failingConnector) Connect(context.Context) (driver.Conn, error) {
	return failingConn{c: c}, nil
}

type failingConn struct {
	driver.Conn
	c failingConnector
}

func (f failingConn) Close() error { return nil }
func (f failingConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	return &failingRows{c: f.c}, nil
}

type failingRows struct{ c failingConnector }

func (r *failingRows) Columns() []string { return make([]string, 14) }
func (r *failingRows) Close() error      { return r.c.closeErr }
func (r *failingRows) Next(values []driver.Value) error {
	if !r.c.scanFailure {
		return io.EOF
	}
	r.c.scanFailure = false
	for i := range values {
		values[i] = ""
	}
	values[1] = int64(1)
	values[12] = "{}" // cannot decode an object into the dependency slice
	return nil
}
func TestListCloseError(t *testing.T) {
	for _, tc := range []struct {
		name string
		bad  bool
	}{{"EOF", false}, {"decode", true}} {
		t.Run(tc.name, func(t *testing.T) {
			closeErr := errors.New("close failed")
			db := sql.OpenDB(failingConnector{scanFailure: tc.bad, closeErr: closeErr})
			defer func() {
				if err := db.Close(); err != nil {
					t.Error(err)
				}
			}()
			_, err := New(t.Context(), &store.DB{DB: db}).List()
			if !errors.Is(err, closeErr) {
				t.Errorf("missing close error: %v", err)
			}
			var decode *json.UnmarshalTypeError
			if errors.As(err, &decode) != tc.bad {
				t.Errorf("unexpected decode error state: %v", err)
			}
		})
	}
}

func TestOfflineTrace(t *testing.T) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := store.Open(ctx, ":memory:")
	check(err)
	defer func() { check(db.Close()) }()
	w := New(ctx, db)
	engine := events.New(db)
	save := func(d Draft) Item { v, e := w.Save(d); check(e); return v }
	a := save(Draft{Title: "A", Status: "todo", Priority: "low"})
	b := save(Draft{Title: "B", Status: "todo", Priority: "low"})
	check(engine.Scan())
	box, err := engine.Inbox()
	check(err)
	if len(box.Items) != 1 || box.Items[0].Count != 2 {
		t.Fatal("expected merged creations", box)
	}
	list, err := engine.Timeline(events.Filter{TargetType: "summary", TargetID: box.Items[0].ID})
	check(err)
	if len(list) != 2 {
		t.Fatal(list)
	}
	a.Title = "rename"
	a = save(a.Draft)
	a.BlockedBy = []workspace.Ref{b.Ref}
	a = save(a.Draft)
	check(workspace.New(ctx, db).DeleteObject(b.Ref))
	a, err = w.Get(a.Ref.ID)
	check(err)
	for _, status := range []string{"blocked", "todo", "cancelled"} {
		a.Status = status
		a = save(a.Draft)
	}
	check(engine.Scan())
	list, err = engine.Timeline(events.Filter{SubjectType: "work_item", SubjectID: a.Ref.ID})
	check(err)
	if len(list) != 6 || list[0].Outcome != "skipped" || list[3].Snapshot != list[5].Snapshot || list[4].Snapshot == list[3].Snapshot {
		t.Fatal(list)
	}
	for _, ev := range list {
		c, e := engine.Trace(ev.ID)
		check(e)
		if ev.Snapshot == "" || len(c.Edges) == 0 || c.Edges[0].RuleVersion != 1 || c.Edges[0].RuleID != "change" {
			t.Fatal(c)
		}
	}
}

func TestCancelledSearchCandidates(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(root, "search.sqlite")
	db, err := store.Open(ctx, path)
	check(err)
	w := workspace.New(ctx, db)
	s := New(ctx, db)
	agent, err := workspace.NewAgent(w, root, nil)
	check(err)
	a, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "甲"})
	check(err)
	b, err := w.SaveEntity(workspace.EntityDraft{Kind: "person", Name: "乙"})
	check(err)
	p, err := w.SaveCommitment(workspace.CommitmentDraft{PromisorID: a.Ref.ID, PromiseeID: b.Ref.ID, Body: "谷雨承诺", Status: "agreed"})
	check(err)
	x, err := s.Save(Draft{Title: "谷雨事项", Status: "todo", Priority: "high"})
	check(err)
	verify := func(stage string) {
		t.Helper()
		for _, tc := range []struct {
			term, state string
			ref         workspace.Ref
		}{{p.Body, p.Status, p.Ref}, {x.Title, x.Status, x.Ref}} {
			hits, err := w.Search(tc.term)
			check(err)
			visible := tc.state != "cancelled"
			if len(hits) > 1 || (len(hits) == 1) != visible || len(hits) == 1 && hits[0].Ref != tc.ref {
				t.Errorf("%s Search %s (%s): %v", stage, tc.term, tc.state, hits)
			}
			for _, states := range [][]string{nil, {"cancelled"}, {"done"}, {"todo", "agreed"}} {
				q := workspace.ChatQuery{Query: tc.term, Kinds: []string{tc.ref.Kind}, States: states}
				page, err := agent.SearchChat(q)
				check(err)
				want := visible
				if len(states) > 0 {
					want = slices.Contains(states, tc.state)
				}
				if page.Incomplete || page.Next != "" || len(page.Hits) > 1 || (len(page.Hits) == 1) != want {
					t.Errorf("%s SearchChat %s (%s) filter=%v: %d hits", stage, tc.term, tc.state, states, len(page.Hits))
					continue
				}
				if want {
					h := page.Hits[0]
					if h.State != tc.state || h.Ref.Kind != tc.ref.Kind || h.Ref.ID != tc.ref.ID || h.Ref.Revision != tc.ref.Revision {
						t.Fatal(stage, h)
					}
					_, err = agent.OpenChatHit(h.Ref, h.Locator)
					check(err)
				}
			}
		}
	}
	verify("initial")
	x.Status = "done"
	x, err = s.Save(x.Draft)
	check(err)
	verify("completed")
	x.Status = "cancelled"
	x, err = s.Save(x.Draft)
	check(err)
	p.Status = "cancelled"
	p, err = w.SaveCommitment(p.CommitmentDraft)
	check(err)
	verify("cancelled")
	check(w.RebuildSearch())
	verify("rebuilt")
	check(db.Close())
	db, err = store.Open(ctx, path)
	check(err)
	defer func() { check(db.Close()) }()
	w = workspace.New(ctx, db)
	agent, err = workspace.NewAgent(w, root, nil)
	check(err)
	verify("reopened")
	// Only work items can be reopened. Cancellation is terminal for commitments.
	x.Status = "todo"
	x, err = New(ctx, db).Save(x.Draft)
	check(err)
	verify("restored")
}
