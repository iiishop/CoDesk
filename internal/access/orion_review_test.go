package access

import (
	"context"
	"database/sql"
	"slices"
	"testing"
	"time"
)

// Use the synthetic adapter and in-memory workspace from access_test.go.
func TestOrionPreviewLineage(t *testing.T) {
	for _, change := range []bool{false, true} {
		name := "unchanged"
		if change {
			name = "source_changed"
		}
		t.Run(name, func(t *testing.T) {
			d, _ := setup(t)
			ctx := t.Context()
			source := first
			o := New(d, map[string]Resolver{"sample": func(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
				if r == summary {
					return Node{Sources: []Ref{source}, Load: func() (string, error) { return "synthetic", nil }}, nil
				}
				return sample(ctx, tx, r)
			}}, local)
			v, err := o.Preview(ctx, draft())
			if err != nil {
				t.Fatal(err)
			}
			i := slices.IndexFunc(v.Changes, func(c Change) bool { return c.Ref == summary })
			if i < 0 || !slices.Equal(v.Changes[i].After, []string{"a"}) {
				t.Fatal("expected preview for a only", v.Changes)
			}
			if change {
				source = second
			}
			err = o.Confirm(ctx, v)
			if !change && err != nil {
				t.Fatal(err)
			}
			if change && err == nil {
				t.Error("accepted obsolete preview")
			}
			if change {
				var n int
				if err := d.QueryRow("SELECT COUNT(*) FROM access_policy WHERE actor='owner'").Scan(&n); err != nil || n != 0 {
					t.Errorf("expected no policy write, got %d, err=%v", n, err)
				}
			}
			check(t, o, summary, false, "b")
			check(t, o, summary, !change, "a")
		})
	}
}

func TestOrionProcessingWindow(t *testing.T) {
	for _, expire := range []bool{false, true} {
		name := "still_valid"
		if expire {
			name = "expired_during_load"
		}
		t.Run(name, func(t *testing.T) {
			d, _ := setup(t)
			ctx := t.Context()
			now := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
			end := now.Add(time.Second)
			o := New(d, map[string]Resolver{"sample": func(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
				n, err := sample(ctx, tx, r)
				if r == field {
					n.Load = func() (string, error) {
						if expire {
							now = end
						}
						return "synthetic", nil
					}
				}
				return n, err
			}}, local)
			o.now = func() time.Time { return now }
			p := draft()
			p.Projects = []Membership{{Project: "p", Person: "a", Until: end}}
			p.Scopes[2].Include = []Selector{{"project", "p", ""}}
			apply(t, o, p)
			check(t, o, field, true, "a")
			calls := 0
			q := Request{Action: Report, Audience: []string{"a"}, Channel: local.ID}
			_, err := o.Process(ctx, q, []Ref{field}, local, func(parts []string) (string, error) {
				calls++
				return "synthetic report", nil
			})
			t.Logf("calls=%d Process err=%v", calls, err)
			if expire && (calls != 0 || err == nil) {
				t.Error("must reject before invocation when membership expires during load")
			}
			if !expire && (calls != 1 || err != nil) {
				t.Error("valid processing should succeed once")
			}
			check(t, o, field, !expire, "a")
		})
	}
}
