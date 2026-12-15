package access

import (
	"context"
	"database/sql"
	"slices"
	"time"
)

type directory struct {
	kinds   map[string]string
	members map[Selector][]string
}

func (d directory) add(s Selector, id string) {
	if !slices.Contains(d.members[s], id) {
		d.members[s] = append(d.members[s], id)
	}
}

func directoryAt(ctx context.Context, tx *sql.Tx, now time.Time, projects []Membership) (directory, error) {
	d := directory{map[string]string{}, map[Selector][]string{}}
	rows, err := tx.QueryContext(ctx, "SELECT id,kind FROM entity WHERE deleted=0 AND redirect_to IS NULL ORDER BY id")
	if err != nil {
		return d, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, k string
		if err = rows.Scan(&id, &k); err != nil {
			return d, err
		}
		d.kinds[id] = k
		if k == "person" {
			d.add(Selector{k, id, ""}, id)
		}
	}
	if err = rows.Err(); err != nil {
		return d, err
	}
	for _, p := range projects {
		if d.kinds[p.Person] == "person" && d.kinds[p.Project] == "project" && active(now, p.From, p.Until) {
			d.add(Selector{"project", p.Project, ""}, p.Person)
		}
	}
	rows, err = tx.QueryContext(ctx, `SELECT a.entity_id,a.organization_id,coalesce(a.department_id,''),a.title,a.valid_from,a.valid_to
 FROM entity_affiliation a LEFT JOIN entity t ON t.id=a.department_id
 WHERE a.is_current=1 AND (a.department_id IS NULL OR t.organization_id=a.organization_id)
 ORDER BY a.entity_id`)
	if err != nil {
		return d, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, org, team, title, from, until string
		if err = rows.Scan(&id, &org, &team, &title, &from, &until); err != nil {
			return d, err
		}
		if d.kinds[id] != "person" || d.kinds[org] != "organization" || team != "" && d.kinds[team] != "team" {
			continue
		}
		if !CurrentTerm(now, from, until) {
			continue
		}
		d.add(Selector{"organization", org, ""}, id)
		if team != "" {
			d.add(Selector{"team", team, ""}, id)
		}
		if title != "" {
			d.add(Selector{"role", org, title}, id)
		}
	}
	return d, rows.Err()
}

func active(now, from, until time.Time) bool {
	return !now.Before(from) && (until.IsZero() || now.Before(until))
}

func (d directory) matches(list []Selector, id string) bool {
	for _, s := range list {
		if slices.Contains(d.members[s], id) {
			return true
		}
	}
	return false
}

// Inspect is owner-only. Enumerate labels and effective members in the
// same snapshot so a roster change cannot be paired with a newer version.
func (o *Owner) Inspect(ctx context.Context, visit func(*sql.Tx, Policy, string, map[Selector][]string) error) error {
	return o.with(ctx, false, func(s *snapshot) error {
		return visit(s.tx, s.policy, s.version, s.dir.members)
	})
}

// CurrentTerm applies the directory's half-open validity window to a role.
func CurrentTerm(now time.Time, from, until string) bool {
	start, e1 := time.Parse(time.RFC3339Nano, from)
	end, e2 := time.Parse(time.RFC3339Nano, until)
	return (from == "" || e1 == nil) && (until == "" || e2 == nil) && active(now, start, end)
}

// MembersTx reads effective selectors under the exact policy being approved.
func (o *Owner) MembersTx(ctx context.Context, tx *sql.Tx, version string) (map[Selector][]string, error) {
	s, err := o.snapshotAt(ctx, tx)
	if err != nil || s.version != version {
		return nil, ErrRestricted
	}
	return s.dir.members, nil
}
