package access

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

var doc = Ref{"document", "d", 1, ""}
var first = Ref{"paragraph", "d", 1, "1"}
var second = Ref{"paragraph", "d", 1, "2"}
var field = Ref{"sample", "field", 1, ""}
var summary = Ref{"sample", "summary", 1, ""}
var local = Channel{"offline", true}
var cloud = Channel{"remote", false}

func exec(t *testing.T, d *store.DB, q string) {
	t.Helper()
	if _, err := d.Exec(q); err != nil {
		t.Fatal(err)
	}
}

func setup(t *testing.T) (*store.DB, *Owner) {
	d, err := store.Open(t.Context(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	})
	exec(t, d, `INSERT INTO entity(id,revision,kind,name) VALUES('a',1,'person','Sam'),('b',1,'person','Sam'),('o',1,'organization','O'),('p',1,'project','P');
 INSERT INTO entity(id,revision,kind,name,organization_id) VALUES('t',1,'team','T','o');
 INSERT INTO entity_affiliation VALUES('a','o','t','CTO',1,'','','');
 INSERT INTO document VALUES('d',1,0);
 INSERT INTO document_revision VALUES('d',1,'PRIVATE','ONE

TWO','now');`)
	o := New(d, map[string]Resolver{"sample": sample}, local, cloud)
	return d, o
}

func sample(_ context.Context, _ *sql.Tx, r Ref) (Node, error) {
	switch r {
	case field:
		return Node{Parent: &doc, Load: func() (string, error) { return "FIELD", nil }}, nil
	case summary:
		return Node{Sources: []Ref{field, second}}, nil
	}
	return Node{}, ErrRestricted
}

func draft() Policy {
	return Policy{Scopes: []Scope{
		{ID: "fixed", Name: "Fixed", Include: []Selector{{"person", "a", ""}}},
		{ID: "role", Name: "CTO", Include: []Selector{{"role", "o", "CTO"}}},
		{ID: "team", Name: "Department", Include: []Selector{{"team", "t", ""}}},
		{ID: "all", Name: "Both", Include: []Selector{{"person", "a", ""}, {"person", "b", ""}}},
	}, Bindings: []Binding{
		{Ref: doc, Scopes: []string{"all"}, AI: "local"},
		{Ref: first, Scopes: []string{"fixed", "role"}, AI: "local"},
		{Ref: field, Scopes: []string{"team"}, AI: "local"},
		{Ref: summary, Scopes: []string{"all"}, AI: "local"},
	}}
}

func apply(t *testing.T, o *Owner, p Policy) {
	t.Helper()
	v, err := o.Preview(t.Context(), p)
	if err != nil {
		t.Fatal(err)
	}
	if err = o.Confirm(t.Context(), v); err != nil {
		t.Fatal(err)
	}
}

func check(t *testing.T, o *Owner, r Ref, want bool, ids ...string) {
	t.Helper()
	d := o.Decisions().Check(t.Context(), Request{Action: Report, Audience: ids, Channel: "offline"}, r)
	if d.Allowed != want || !want && d.Reason != "restricted" {
		t.Fatalf("%v %v: %+v", r, ids, d)
	}
}

func TestDefaultAndRegistration(t *testing.T) {
	d, o := setup(t)
	ctx := t.Context()
	if !o.Check(ctx, Request{Action: Read}, first).Allowed {
		t.Fatal("owner read")
	}
	check(t, o, first, false, "a")
	if o.Check(ctx, Request{Action: Private, Channel: "offline"}, first).Allowed {
		t.Fatal("implicit processing")
	}
	apply(t, o, draft())
	check(t, New(d, nil, local), field, false, "a")
	check(t, o, field, true, "a")
	check(t, o, field, false, "b")
	check(t, o, field, false, "Sam")
	check(t, o, field, false)
	check(t, o, second, true, "a", "b")
	check(t, o, summary, false, "a", "b")
	check(t, o, summary, true, "a")
	for _, q := range []Request{{Action: "unknown"}, {Action: Report, Audience: []string{"a"}}, {Action: Private, Channel: "offline", Audience: []string{"a"}}, {Action: Read, Channel: "offline"}} {
		if o.Check(ctx, q, first).Allowed {
			t.Fatal(q)
		}
	}
	exec(t, d, "UPDATE document SET deleted=1")
	check(t, o, summary, false, "a")
}

func TestChanges(t *testing.T) {
	d, o := setup(t)
	p := draft()
	apply(t, o, p)
	check(t, o, first, true, "a")
	exec(t, d, "UPDATE entity_affiliation SET entity_id='b'")
	check(t, o, first, false, "a")
	check(t, o, first, false, "b")
	check(t, o, summary, true, "b")
	p.Bindings[1].Scopes = []string{"role"}
	apply(t, o, p)
	check(t, o, first, true, "b")
	p.Bindings[1].Override = []string{"a"}
	apply(t, o, p)
	check(t, o, first, true, "a")
	check(t, o, first, false, "b")
	check(t, o, field, false, "a")
	p.Bindings[0].Override = []string{"b"}
	apply(t, o, p)
	check(t, o, first, false, "a")
	exec(t, d, "UPDATE entity_affiliation SET department_id=NULL")
	check(t, o, summary, false, "b")
	exec(t, d, `UPDATE document SET revision=2;
 INSERT INTO document_revision VALUES('d',2,'new','TWO

ONE edited','now')`)
	check(t, o, first, false, "b")
	check(t, o, Ref{"paragraph", "d", 2, "1"}, false, "b")
}

func TestPreviewAndProcessing(t *testing.T) {
	_, o := setup(t)
	ctx := t.Context()
	p := draft()
	v, err := o.Preview(ctx, p)
	if err != nil || len(v.Changes[0].Before) != 0 || len(v.Changes[0].After) != 2 {
		t.Fatal(v, err)
	}
	check(t, o, first, false, "a")
	if err = o.Confirm(ctx, v); err != nil {
		t.Fatal(err)
	}
	if o.Confirm(ctx, v) == nil {
		t.Fatal("replay")
	}
	q := Request{Action: Report, Audience: []string{"a"}, Channel: "offline"}
	run := func(c Channel, fn func([]string) (string, error)) (Result, error) {
		return o.Process(ctx, q, []Ref{first, second}, c, fn)
	}
	model := func(s []string) (string, error) {
		if len(s) != 2 || s[0] != "ONE" || s[1] != "TWO" {
			t.Fatal(s)
		}
		return "report", nil
	}
	result, err := run(local, model)
	if err != nil {
		t.Fatal(err)
	}
	send := func(ids []string, s string) error {
		if len(ids) != 1 || ids[0] != "a" || s != "report" {
			t.Fatal(ids, s)
		}
		return nil
	}
	if err = o.Export(ctx, result, send); err != nil {
		t.Fatal(err)
	}
	q.Channel = "remote"
	if _, err = run(cloud, func([]string) (string, error) { t.Fatal("cloud"); return "", nil }); err == nil {
		t.Fatal("cloud")
	}
	q.Channel = "offline"
	p.Bindings[0].AI = "deny"
	if _, err = run(local, func([]string) (string, error) { apply(t, o, p); return "late", nil }); !errors.Is(err, ErrRestricted) {
		t.Fatal("late response", err)
	}
	if o.Export(ctx, result, func([]string, string) error { t.Fatal("stale"); return nil }) == nil {
		t.Fatal("export")
	}
	if !o.Check(ctx, Request{Action: Read}, first).Allowed {
		t.Fatal("owner")
	}
}

func TestExpiryAndPendingPreview(t *testing.T) {
	d, o := setup(t)
	now := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	o.now = func() time.Time { return now }
	p := draft()
	p.Projects = []Membership{{Project: "p", Person: "a", Until: now.Add(time.Hour)}}
	p.Scopes[0].Include = []Selector{{"project", "p", ""}}
	ctx := t.Context()
	v, err := o.Preview(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	if o.Confirm(ctx, v) == nil {
		t.Fatal("confirmed expired preview")
	}
	now = now.Add(-time.Hour)
	apply(t, o, p)
	check(t, o, first, true, "a")
	now = now.Add(time.Hour)
	check(t, o, first, false, "a")
	p.Scopes[3].Exclude = []Selector{{"team", "t", ""}}
	apply(t, o, p)
	check(t, o, second, false, "a")
	exec(t, d, "UPDATE entity SET deleted=1 WHERE id='t'")
	check(t, o, second, false, "a")
}

func TestAdapterEndToEnd(t *testing.T) {
	_, o := setup(t)
	ctx := t.Context()
	p := draft()
	apply(t, o, p)
	q := Request{Action: Report, Audience: []string{"a"}, Channel: "offline"}
	run := func() (Result, error) {
		return o.Process(ctx, q, []Ref{field}, local, func(parts []string) (string, error) {
			if len(parts) != 1 || parts[0] != "FIELD" {
				t.Fatal(parts)
			}
			return "output", nil
		})
	}
	r, err := run()
	if err != nil {
		t.Fatal(err)
	}
	q.Audience[0] = "b"
	if err = o.Export(ctx, r, func(ids []string, body string) error {
		if ids[0] != "a" || body != "output" {
			t.Fatal(ids, body)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = run(); err == nil {
		t.Fatal("wrong recipient")
	}
	p.Bindings[2].Override = []string{}
	apply(t, o, p)
	check(t, o, field, false, "a")
	if o.Export(ctx, r, func([]string, string) error { t.Fatal("stale"); return nil }) == nil {
		t.Fatal("stale export")
	}
	stored, err := o.Current(ctx)
	if err != nil || stored.Bindings[2].Override == nil {
		t.Fatal("empty override lost", err)
	}
}

func TestFragmentsAndWrite(t *testing.T) {
	_, o := setup(t)
	ctx := t.Context()
	apply(t, o, draft())
	bad := Ref{"paragraph", "d", 1, "3"}
	ds := o.Batch(ctx, Request{Action: Report, Audience: []string{"b"}, Channel: "offline"}, []Ref{first, second, bad})
	if ds[0].Allowed || len(ds[0].Content) > 0 || !ds[1].Allowed || ds[2].Allowed {
		t.Fatal(ds)
	}
	if parts, err := o.Read(ctx, []Ref{second}); err != nil || parts[0] != "TWO" {
		t.Fatal(parts, err)
	}
	if _, err := o.Read(ctx, []Ref{doc}); err == nil {
		t.Fatal("aggregate")
	}
	err := o.Write(ctx, doc, func(tx *sql.Tx, _ Ref) error {
		if _, err := tx.Exec("UPDATE document SET deleted=1"); err != nil {
			t.Fatal(err)
		}
		return ErrRestricted
	})
	if err == nil || !o.Check(ctx, Request{Action: Read}, doc).Allowed {
		t.Fatal("rollback")
	}
	if err = o.Write(ctx, doc, func(tx *sql.Tx, _ Ref) error { _, err := tx.Exec("UPDATE document SET deleted=1"); return err }); err != nil {
		t.Fatal(err)
	}
	if o.Write(ctx, doc, func(*sql.Tx, Ref) error { t.Fatal("deleted"); return nil }) == nil {
		t.Fatal("deleted")
	}
}

func TestModelAndPrivate(t *testing.T) {
	d, o := setup(t)
	ctx := t.Context()
	p := draft()
	p.Bindings[0].AI = "models"
	p.Bindings[0].Models = []string{"remote"}
	apply(t, o, p)
	check(t, o, second, false, "a")
	q := Request{Action: Private, Channel: "remote"}
	r, err := o.Process(ctx, q, []Ref{second}, cloud, func(s []string) (string, error) { return s[0], nil })
	if err != nil {
		t.Fatal(err)
	}
	if o.Export(ctx, r, func([]string, string) error { t.Fatal("private"); return nil }) == nil {
		t.Fatal("private")
	}
	exec(t, d, "DROP TABLE access_epoch")
	if o.Check(ctx, Request{Action: Read}, doc).Allowed {
		t.Fatal("offline")
	}
}

func TestSourceReplacementAndCycle(t *testing.T) {
	d, _ := setup(t)
	ctx := t.Context()
	source := first
	o := New(d, map[string]Resolver{"sample": func(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
		if r == summary {
			return Node{Sources: []Ref{source}, Load: func() (string, error) { return "synthetic", nil }}, nil
		}
		return sample(ctx, tx, r)
	}}, local)
	apply(t, o, draft())
	q := Request{Action: Report, Audience: []string{"a"}, Channel: local.ID}
	r, err := o.Process(ctx, q, []Ref{summary}, local, func(parts []string) (string, error) { return parts[0], nil })
	if err != nil {
		t.Fatal(err)
	}
	source = second
	if _, err = o.View(ctx, r); err == nil {
		t.Fatal("substituted source remained authorized")
	}
	source = summary
	check(t, o, summary, false, "a")
}

func TestScopeValidationAndExpiry(t *testing.T) {
	d, o := setup(t)
	ctx := t.Context()
	p := draft()
	p.Scopes[0].Include[0].ID = "Sam"
	if _, err := o.Preview(ctx, p); err == nil {
		t.Fatal("ambiguous name")
	}
	p = draft()
	p.Scopes[2].Include = []Selector{{"organization", "o", ""}}
	apply(t, o, p)
	check(t, o, field, true, "a")
	exec(t, d, "UPDATE entity_affiliation SET valid_to='2000-01-01T00:00:00Z'")
	check(t, o, field, false, "a")
	exec(t, d, "UPDATE entity_affiliation SET valid_to='',valid_from='2999-01-01T00:00:00Z'")
	check(t, o, field, false, "a")
	exec(t, d, "UPDATE entity_affiliation SET valid_from='',is_current=0")
	check(t, o, field, false, "a")
}

func TestAmbiguousRoleAndAuditRollback(t *testing.T) {
	d, o := setup(t)
	ctx := t.Context()
	p := draft()
	apply(t, o, p)
	exec(t, d, `INSERT INTO entity_affiliation VALUES('b','o','t','CTO',1,'','','')`)
	check(t, o, first, false, "a")
	exec(t, d, `DELETE FROM entity_affiliation WHERE entity_id='b';
 CREATE TRIGGER abort_grant BEFORE INSERT ON access_policy BEGIN SELECT RAISE(ABORT,'fault'); END;`)
	check(t, o, first, true, "a")
	p.Bindings[1].Override = []string{}
	v, err := o.Preview(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if o.Confirm(ctx, v) == nil {
		t.Fatal("audit write failed open")
	}
	check(t, o, first, true, "a")
	exec(t, d, "DROP TRIGGER abort_grant")
	if err = o.Confirm(ctx, v); err != nil {
		t.Fatal(err)
	}
	check(t, o, first, false, "a")
	var count int
	if err = d.QueryRow("SELECT count(*) FROM access_policy WHERE actor='owner' AND instr(policy,'PRIVATE')=0").Scan(&count); err != nil || count != 2 {
		t.Fatal(count, err)
	}
}

func TestPreviewNestedLineage(t *testing.T) {
	for _, change := range []string{"parent revision", "unavailable", "cycle", "removed binding"} {
		t.Run(change, func(t *testing.T) {
			d, _ := setup(t)
			ctx := t.Context()
			parent := Ref{"sample", "parent", 1, ""}
			active := parent
			o := New(d, map[string]Resolver{"sample": func(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
				switch r {
				case summary:
					return Node{Sources: []Ref{field}}, nil
				case field:
					return Node{Parent: &active}, nil
				case parent, Ref{"sample", "parent", 2, ""}:
					return Node{Parent: &doc}, nil
				}
				return Node{}, ErrRestricted
			}}, local)
			p := draft()
			p.Bindings = append(p.Bindings[:2], p.Bindings[3])
			expected := 0
			if change == "removed binding" {
				apply(t, o, p)
				expected++
				p.Bindings = p.Bindings[:2]
			}
			v, err := o.Preview(ctx, p)
			if err != nil {
				t.Fatal(err)
			}
			switch change {
			case "unavailable":
				active.ID = "missing"
			case "cycle":
				active = summary
			default:
				active.Revision++
			}
			if err = o.Confirm(ctx, v); err == nil {
				t.Fatal("accepted changed nested parent")
			}
			var count int
			if err = d.QueryRow("SELECT count(*) FROM access_policy WHERE actor='owner'").Scan(&count); err != nil || count != expected {
				t.Fatal(count, err)
			}
			if change == "parent revision" || change == "removed binding" {
				apply(t, o, p)
			}
		})
	}
}

func TestProcessSourceChangeDuringLoad(t *testing.T) {
	d, _ := setup(t)
	source := first
	o := New(d, map[string]Resolver{"sample": func(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
		if r == summary {
			return Node{Sources: []Ref{source}, Load: func() (string, error) { source = second; return "synthetic", nil }}, nil
		}
		return sample(ctx, tx, r)
	}}, local)
	apply(t, o, draft())
	q := Request{Action: Report, Audience: []string{"a"}, Channel: local.ID}
	_, err := o.Process(t.Context(), q, []Ref{summary}, local, func([]string) (string, error) { t.Fatal("called with changed source"); return "", nil })
	if !errors.Is(err, ErrRestricted) {
		t.Fatal(err)
	}
}

func TestRemoveObsoleteDocumentGrants(t *testing.T) {
	d, o := setup(t)
	p := draft()
	p.Bindings = p.Bindings[:2]
	apply(t, o, p)
	v, err := o.Preview(t.Context(), Policy{})
	if err != nil {
		t.Fatal(err)
	}
	exec(t, d, "UPDATE document SET revision=2; INSERT INTO document_revision VALUES('d',2,'edited','TWO','now')")
	if err = o.Confirm(t.Context(), v); !errors.Is(err, ErrRestricted) {
		t.Fatal("retired since preview", err)
	}
	p.Bindings = p.Bindings[:1]
	p.Bindings[0].Ref.Revision = 2
	apply(t, o, p)
	check(t, o, Ref{"paragraph", "d", 2, "1"}, true, "b")
}

func TestSelectionRejectsBrokenSourceEvenWithOtherAllowedMaterial(t *testing.T) {
	d, o := setup(t)
	apply(t, o, draft())
	q := Request{Action: Private, Channel: local.ID}
	permitted := first
	if !o.Check(t.Context(), q, permitted).Allowed {
		t.Fatal("fixture missing permitted material")
	}
	g := New(d, map[string]Resolver{"sample": sample, "broken": func(context.Context, *sql.Tx, Ref) (Node, error) {
		return Node{Parent: &doc, Sources: []Ref{{"document", "missing", 1, ""}}, Load: func() (string, error) { t.Fatal("loaded broken source"); return "", nil }}, nil
	}}, cloud, local)
	v := g.Check(t.Context(), q, permitted).Version
	if _, e := g.Select(t.Context(), v, q, []Ref{permitted, {"broken", "x", 1, ""}}); e == nil {
		t.Fatal("silently ignored a missing source")
	}
}
