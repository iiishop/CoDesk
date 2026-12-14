package access

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

// Only a resolver that verified retirement in the store may signal this.
// A missing record, unknown adapter or read failure cannot prove retirement.
var errRetired = fmt.Errorf("retired revision: %w", ErrRestricted)

type snapshot struct {
	nodes   map[Ref]Node
	ctx     context.Context
	tx      *sql.Tx
	gate    *Gate
	now     time.Time
	policy  Policy
	scopes  map[string]Scope
	rules   map[Ref]Binding
	dir     directory
	version string
}

func (g *Gate) with(ctx context.Context, commit bool, fn func(*snapshot) error) (err error) {
	if g == nil || g.db == nil || g.db.DB == nil {
		return ErrRestricted
	}
	tx, err := g.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	s, err := g.snapshotAt(ctx, tx)
	if err != nil {
		return err
	}
	if err = fn(s); err != nil {
		return err
	}
	if commit {
		return tx.Commit()
	}
	return ctx.Err()
}

func (s *snapshot) index() error {
	d, err := directoryAt(s.ctx, s.tx, s.now, s.policy.Projects)
	if err != nil {
		return err
	}
	s.dir = d
	s.scopes = map[string]Scope{}
	s.rules = map[Ref]Binding{}
	for _, scope := range s.policy.Scopes {
		if scope.ID == "" || strings.TrimSpace(scope.Name) == "" || s.scopes[scope.ID].ID != "" {
			return ErrRestricted
		}
		s.scopes[scope.ID] = scope
	}
	for _, b := range s.policy.Bindings {
		if _, dup := s.rules[b.Ref]; dup {
			return ErrRestricted
		}
		for _, id := range b.Scopes {
			if id == "" || s.scopes[id].ID == "" {
				return ErrRestricted
			}
		}
		switch b.AI {
		case "deny", "local":
			if len(b.Models) != 0 {
				return ErrRestricted
			}
		case "models":
			if len(b.Models) == 0 {
				return ErrRestricted
			}
		default:
			return ErrRestricted
		}
		s.rules[b.Ref] = b
	}
	return nil
}

func (s *snapshot) validate(previous []Binding) error {
	for _, m := range s.policy.Projects {
		if s.dir.kinds[m.Project] != "project" || s.dir.kinds[m.Person] != "person" || !m.Until.IsZero() && !m.From.Before(m.Until) {
			return ErrRestricted
		}
	}
	for _, scope := range s.scopes {
		for _, list := range [][]Selector{scope.Include, scope.Exclude} {
			for _, x := range list {
				if x.ID == "" {
					return ErrRestricted
				}
				switch x.Kind {
				case "person", "team", "organization", "project":
					if s.dir.kinds[x.ID] != x.Kind || x.Title != "" {
						return ErrRestricted
					}
				case "role":
					if s.dir.kinds[x.ID] != "organization" || strings.TrimSpace(x.Title) == "" {
						return ErrRestricted
					}
				default:
					return ErrRestricted
				}
			}
		}
	}
	// Only a grant already stored on this exact revision and fragment
	// can remain dormant after a channel is removed. Never register it as live.
	priorModels := make(map[Ref][]string, len(previous))
	for _, old := range previous {
		if old.AI == "models" {
			priorModels[old.Ref] = old.Models
		}
	}
	for _, b := range s.rules {
		for _, id := range b.Override {
			if s.dir.kinds[id] != "person" {
				return ErrRestricted
			}
		}
		for _, id := range b.Models {
			if _, ok := s.gate.channels[id]; !ok && !slices.Contains(priorModels[b.Ref], id) {
				return ErrRestricted
			}
		}
		// Owner reads traverse every edge, even for private resources with
		// no eligible recipients. A partial audience walk can short circuit.
		if !s.allowed(Request{Action: Read}, b.Ref) {
			return ErrRestricted
		}
	}
	// Removing a child rule restores inheritance and may itself grant access.
	for _, b := range previous {
		if _, kept := s.rules[b.Ref]; kept {
			continue
		}
		if _, err := s.resolve(b.Ref); err == errRetired {
			// Already retired roots can only be removed. They have no live
			// edge entry, so retirement between preview and confirm still fails.
			continue
		} else if err != nil {
			return err
		}
		if !s.allowed(Request{Action: Read}, b.Ref) {
			return ErrRestricted
		}
	}
	return nil
}

func (o *Owner) Current(ctx context.Context) (Policy, error) {
	var p Policy
	err := o.with(ctx, false, func(s *snapshot) error { p = s.policy; return nil })
	return p, err
}

func (s *snapshot) people(r Ref) []string {
	var ids []string
	for id, k := range s.dir.kinds {
		if k == "person" && s.permit(r, []string{id}, Channel{}, map[Ref]bool{}) {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

func (o *Owner) Preview(ctx context.Context, p Policy) (Preview, error) {
	return o.PreviewIncluding(ctx, p, nil)
}

// PreviewIncluding includes live children whose effective grant changes
// through inheritance even though the policy has no binding for them.
func (o *Owner) PreviewIncluding(ctx context.Context, p Policy, children []Ref) (Preview, error) {
	var v Preview
	body, err := json.Marshal(p)
	if err != nil {
		return v, err
	}
	err = o.with(ctx, false, func(s *snapshot) error {
		next := *s
		next.policy = p
		if err := next.index(); err != nil {
			return err
		}
		if err := next.validate(s.policy.Bindings); err != nil {
			return err
		}
		pending, err := next.fingerprint(0, 0, string(body))
		if err != nil {
			return err
		}
		v = Preview{pending: pending, owner: o, body: string(body), version: s.version}
		for _, b := range p.Bindings {
			v.Changes = append(v.Changes, Change{b.Ref, s.people(b.Ref), next.people(b.Ref)})
		}
		for _, b := range s.policy.Bindings {
			if _, ok := next.rules[b.Ref]; !ok {
				v.Changes = append(v.Changes, Change{b.Ref, s.people(b.Ref), next.people(b.Ref)})
			}
		}
		for _, r := range children {
			if _, ok := s.rules[r]; ok {
				continue
			}
			if _, ok := next.rules[r]; ok {
				continue
			}
			if !next.allowed(Request{Action: Read}, r) {
				return ErrRestricted
			}
			v.inherited = append(v.inherited, r)
			before, after := s.people(r), next.people(r)
			if !slices.Equal(before, after) {
				v.Changes = append(v.Changes, Change{r, before, after})
			}
		}
		v.edges = next.edges()
		return nil
	})
	if err != nil {
		return Preview{}, err
	}
	return v, nil
}

func (o *Owner) Confirm(ctx context.Context, v Preview) error {
	if v.owner != o || o == nil {
		return ErrRestricted
	}
	err := o.with(ctx, true, func(s *snapshot) error {
		if s.version != v.version {
			return ErrRestricted
		}
		previous := s.policy.Bindings
		s.policy = Policy{}
		if err := json.Unmarshal([]byte(v.body), &s.policy); err != nil {
			return err
		}
		if err := s.index(); err != nil {
			return err
		}
		if err := s.validate(previous); err != nil {
			return err
		}
		for _, r := range v.inherited {
			if !s.allowed(Request{Action: Read}, r) {
				return ErrRestricted
			}
		}
		pending, err := s.fingerprint(0, 0, v.body)
		if err != nil || pending != v.pending || !s.sameEdges(v.edges) {
			return ErrRestricted
		}
		_, err = s.tx.ExecContext(ctx, "INSERT INTO access_policy(policy,actor) VALUES(?,'owner')", v.body)
		return err
	})
	if err == nil {
		o.db.Changed()
	}
	return err
}

func (s *snapshot) fingerprint(rev, epoch int64, body string) (string, error) {
	// Include effective time windows, even when no database write occurred.
	hash := sha256.New()
	fmt.Fprint(hash, rev, "/", epoch, "/", body)
	enc := json.NewEncoder(hash)
	// Bind even selectors not yet used by policy (e.g. a report audience).
	var keys []Selector
	for k := range s.dir.members {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b Selector) int {
		if a.Kind != b.Kind {
			return strings.Compare(a.Kind, b.Kind)
		}
		if a.ID != b.ID {
			return strings.Compare(a.ID, b.ID)
		}
		return strings.Compare(a.Title, b.Title)
	})
	for _, k := range keys {
		if err := enc.Encode(k); err != nil {
			return "", err
		}
		if err := enc.Encode(s.dir.members[k]); err != nil {
			return "", err
		}
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

// RetiredRevision is only for trusted resolvers which proved supersession.
func RetiredRevision() error { return errRetired }

func (g *Gate) snapshotAt(ctx context.Context, tx *sql.Tx) (*snapshot, error) {
	var rev, epoch int64
	var body string
	err := tx.QueryRowContext(ctx, `SELECT version,policy,value FROM access_policy CROSS JOIN access_epoch WHERE id=1 ORDER BY version DESC LIMIT 1`).Scan(&rev, &body, &epoch)
	if err != nil {
		return nil, err
	}
	s := &snapshot{nodes: map[Ref]Node{}, ctx: ctx, tx: tx, gate: g, now: g.now()}
	if err = json.Unmarshal([]byte(body), &s.policy); err != nil {
		return nil, err
	}
	if err = s.index(); err != nil {
		return nil, err
	}
	s.version, err = s.fingerprint(rev, epoch, body)
	if err != nil {
		return nil, err
	}

	return s, nil
}

// CheckTx fences the write of a derived revision in the caller's transaction.
func (g *Gate) CheckTx(ctx context.Context, tx *sql.Tx, q Request, r Ref, version string) error {
	s, err := g.snapshotAt(ctx, tx)
	if err != nil || s.version != version || !s.allowed(q, r) {
		return ErrRestricted
	}
	return nil
}

// AuthorizeTx returns the current policy fingerprint only after all references
// have been authorized in the caller's transaction. Use CheckTx to commit a
// proposal against a previously approved fingerprint.
func (g *Gate) AuthorizeTx(ctx context.Context, tx *sql.Tx, q Request, refs []Ref) (string, error) {
	s, err := g.snapshotAt(ctx, tx)
	if err != nil {
		return "", ErrRestricted
	}
	for _, r := range refs {
		if !s.allowed(q, r) {
			return "", ErrRestricted
		}
	}
	return s.version, nil
}

// PrivateStampTx binds a private projection to its complete source graph,
// current text and policy. No material leaves this transaction.
func (g *Gate) PrivateStampTx(ctx context.Context, tx *sql.Tx, version, channel string, refs []Ref) (string, error) {
	s, e := g.snapshotAt(ctx, tx)
	if e != nil || s.version != version {
		return "", ErrRestricted
	}
	for _, r := range refs {
		if !s.allowed(Request{Action: Read}, r) {
			return "", ErrRestricted
		}
	}
	parts, e := s.load(Request{Action: Private, Channel: channel}, refs)
	if e != nil {
		return "", ErrRestricted
	}
	hash := sha256.New()
	enc := json.NewEncoder(hash)
	if e = enc.Encode(parts); e != nil {
		return "", e
	}
	edges := s.edges()
	seen := map[Ref]bool{}
	for queue := slices.Clone(refs); len(queue) > 0; {
		r := queue[0]
		queue = queue[1:]
		if seen[r] || r == (Ref{}) {
			continue
		}
		seen[r] = true
		if e = enc.Encode(r); e != nil {
			return "", e
		}
		if e = enc.Encode(edges[r]); e != nil {
			return "", e
		}
		queue = append(queue, edges[r]...)
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}
