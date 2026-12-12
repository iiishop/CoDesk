package workitem

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"testing"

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

func (r *failingRows) Columns() []string { return make([]string, 13) }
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
	values[11] = "{}" // cannot decode an object into the dependency slice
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
