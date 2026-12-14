package access

import (
	"context"
	"database/sql"
	"maps"
	"slices"
)

func (s *snapshot) resolve(r Ref) (Node, error) {
	if n, ok := s.nodes[r]; ok {
		return n, nil
	}
	f := s.gate.resolvers[r.Kind]
	if r.Kind == "" || r.ID == "" || r.Revision < 1 || f == nil {
		return Node{}, ErrRestricted
	}
	n, err := f(s.ctx, s.tx, r)
	if err != nil {
		return Node{}, err
	}
	if n.Parent != nil {
		parent := *n.Parent
		n.Parent = &parent
	}
	n.Sources = slices.Clone(n.Sources)
	s.nodes[r] = n
	return n, nil
}

func (s *snapshot) includes(b Binding, id string) bool {
	if b.Override != nil {
		return slices.Contains(b.Override, id)
	}
	for _, key := range b.Scopes {
		scope := s.scopes[key]
		for _, x := range scope.Include {
			if x.Kind == "role" && len(s.dir.members[x]) > 1 {
				return false
			}
		}
		for _, x := range scope.Exclude {
			kind := x.Kind
			if kind == "role" {
				kind = "organization"
			}
			if s.dir.kinds[x.ID] != kind {
				return false
			}
		}
		if !s.dir.matches(scope.Include, id) || s.dir.matches(scope.Exclude, id) {
			return false
		}
	}
	return len(b.Scopes) > 0
}

func (s *snapshot) permit(r Ref, ids []string, c Channel, path map[Ref]bool) bool {
	if path[r] || len(path) >= 64 {
		return false
	}
	n, err := s.resolve(r)
	if err != nil {
		return false
	}
	path[r] = true
	defer delete(path, r)
	if b, ok := s.rules[r]; ok {
		for _, id := range ids {
			if !s.includes(b, id) {
				return false
			}
		}
		if c.ID != "" && !(b.AI == "local" && c.Local || b.AI == "models" && slices.Contains(b.Models, c.ID)) {
			return false
		}
	} else if n.Parent == nil && (len(ids) > 0 || c.ID != "") {
		return false
	}
	if n.Parent != nil && !s.permit(*n.Parent, ids, c, path) {
		return false
	}
	for _, src := range n.Sources {
		if !s.permit(src, ids, c, path) {
			return false
		}
	}
	return true
}

func (s *snapshot) allowed(q Request, r Ref) bool {
	c, known := s.gate.channels[q.Channel]
	switch q.Action {
	case Read, Write:
		if q.Channel != "" || len(q.Audience) != 0 {
			return false
		}
	case Private:
		if !known || len(q.Audience) != 0 {
			return false
		}
	case Report:
		if !known || len(q.Audience) == 0 {
			return false
		}
		for _, id := range q.Audience {
			if s.dir.kinds[id] != "person" {
				return false
			}
		}
	default:
		return false
	}
	return s.permit(r, q.Audience, c, map[Ref]bool{})
}

func (g *Gate) Check(ctx context.Context, q Request, r Ref) Decision {
	return g.Batch(ctx, q, []Ref{r})[0]
}

// Batch is advisory. Only the operation methods below release payloads.
func (g *Gate) Batch(ctx context.Context, q Request, refs []Ref) []Decision {
	out := make([]Decision, len(refs))
	err := g.with(ctx, false, func(s *snapshot) error {
		for i, r := range refs {
			out[i] = Decision{Reason: "restricted", Version: s.version}
			if s.allowed(q, r) {
				out[i] = Decision{Allowed: true, Version: s.version, Content: []Ref{r}}
			}
		}
		return nil
	})
	if err != nil {
		for i := range out {
			out[i] = Decision{Reason: "restricted"}
		}
	}
	return out
}

func (s *snapshot) load(q Request, refs []Ref) ([]string, error) {
	if len(refs) == 0 {
		return nil, ErrRestricted
	}
	var nodes []Node
	for _, r := range refs {
		if !s.allowed(q, r) {
			return nil, ErrRestricted
		}
		n, err := s.resolve(r)
		if err != nil || n.Load == nil {
			return nil, ErrRestricted
		}
		nodes = append(nodes, n)
	}
	var parts []string
	for _, n := range nodes {
		part, err := n.Load()
		if err != nil {
			return nil, err
		}
		parts = append(parts, part)
	}
	return parts, nil
}

func (o *Owner) Read(ctx context.Context, refs []Ref) ([]string, error) {
	var parts []string
	err := o.with(ctx, false, func(s *snapshot) error {
		var err error
		parts, err = s.load(Request{Action: Read}, refs)
		return err
	})
	if err != nil {
		return nil, err
	}
	return parts, nil
}

// Write runs a trusted revision-advancing mutation in the checked transaction.
func (o *Owner) Write(ctx context.Context, r Ref, mutate func(*sql.Tx, Ref) error) error {
	err := o.with(ctx, true, func(s *snapshot) error {
		if mutate == nil || !s.allowed(Request{Action: Write}, r) {
			return ErrRestricted
		}
		return mutate(s.tx, r)
	})
	if err == nil {
		o.db.Changed()
	}
	return err
}

// Process is invoked by the host after confirming the audience. Do not hold
// SQLite while awaiting the model. A late result must survive a fresh check.
func (o *Owner) Process(ctx context.Context, q Request, refs []Ref, c Channel, run func([]string) (string, error)) (Result, error) {
	return o.ProcessAt(ctx, "", q, refs, c, func(parts []string, _ func() bool) (string, error) {
		if run == nil {
			return "", ErrRestricted
		}
		return run(parts)
	})
}

// ProcessAt provides the host with the same lineage check for a delayed
// sidecar dispatch, including any attempt made by the provider transport.
func (o *Owner) ProcessAt(ctx context.Context, version string, q Request, refs []Ref, c Channel, run func([]string, func() bool) (string, error)) (Result, error) {
	if run == nil || q.Action != Private && q.Action != Report || o.channels[q.Channel] != c {
		return Result{}, ErrRestricted
	}
	q.Audience = slices.Clone(q.Audience)
	r := Result{gate: o.ownerGate, request: q, refs: slices.Clone(refs)}
	var parts []string
	err := o.with(ctx, false, func(s *snapshot) error {
		if version != "" && version != s.version {
			return ErrRestricted
		}
		r.version = s.version
		var err error
		parts, err = s.load(q, r.refs)
		r.edges = s.edges()
		return err
	})
	if err != nil {
		return Result{}, err
	}
	// Load may span expiry or a change in lineage. Reopen the store and
	// check the original request immediately before crossing the model boundary.
	if err = o.with(ctx, false, r.recheck); err != nil {
		return Result{}, err
	}
	r.body, err = run(parts, func() bool { return o.with(ctx, false, r.recheck) == nil })
	if err != nil {
		return Result{}, err
	}
	if _, err = o.View(ctx, r); err != nil {
		return Result{}, err
	}
	return r, nil
}

func (o *Owner) release(ctx context.Context, r Result, deliver func([]string, string) error) error {
	if r.gate != o.ownerGate {
		return ErrRestricted
	}
	return o.with(ctx, false, func(s *snapshot) error {
		if err := r.recheck(s); err != nil {
			return err
		}
		return deliver(slices.Clone(r.request.Audience), r.body)
	})
}

func (o *Owner) View(ctx context.Context, r Result) (string, error) {
	var body string
	err := o.release(ctx, r, func(_ []string, text string) error { body = text; return nil })
	if err != nil {
		return "", err
	}
	return body, nil
}

// Export holds the workspace connection for final handoff. The sink must not
// reenter the store or automatically retry an ambiguous external outcome.
func (o *Owner) Export(ctx context.Context, r Result, send func([]string, string) error) error {
	if send == nil || r.request.Action != Report {
		return ErrRestricted
	}
	return o.release(ctx, r, send)
}

// Keep the complete lineage, without retaining loaders or transaction handles.
// An alternate permitted source cannot stand in for a removed original.
func (s *snapshot) edges() map[Ref][]Ref {
	edges := make(map[Ref][]Ref, len(s.nodes))
	for ref, n := range s.nodes {
		var parent Ref
		if n.Parent != nil {
			parent = *n.Parent
		}
		edges[ref] = append([]Ref{parent}, n.Sources...)
	}
	return edges
}

func (s *snapshot) sameEdges(expected map[Ref][]Ref) bool {
	return maps.EqualFunc(s.edges(), expected, slices.Equal[[]Ref])
}

func (r Result) recheck(s *snapshot) error {
	if r.version != s.version {
		return ErrRestricted
	}
	for _, ref := range r.refs {
		if !s.allowed(r.request, ref) {
			return ErrRestricted
		}
	}
	if !s.sameEdges(r.edges) {
		return ErrRestricted
	}

	return s.ctx.Err()
}

// Select checks all references before loading any payload. Unknown and
// retired selections invalidate the request; a known denied item is omitted.
func (o *Owner) Select(ctx context.Context, version string, q Request, refs []Ref) ([]Ref, error) {
	var selected []Ref
	err := o.with(ctx, false, func(s *snapshot) error {
		if version != s.version {
			return ErrRestricted
		}
		seen := map[Ref]bool{}
		for _, r := range refs {
			n, e := s.resolve(r)
			if e != nil || n.Load == nil || seen[r] || !s.allowed(Request{Action: Read}, r) {
				return ErrRestricted
			}
			seen[r] = true
			if s.allowed(q, r) {
				selected = append(selected, r)
			}
		}
		if len(selected) == 0 {
			return ErrRestricted
		}
		return nil
	})
	if err != nil {
		return nil, ErrRestricted
	}
	return selected, nil
}

func (v Preview) Version() string { return v.version }

// Only traverse edges after both authorization passes have resolved the
// complete acyclic graph. Never use an exclusion to disclose a hidden edge.
func (s *snapshot) privateDecision(channel string, r Ref, omit func(Ref) bool) Decision {
	d := Decision{Version: s.version, Reason: "restricted"}
	if !s.allowed(Request{Action: Read}, r) || !s.allowed(Request{Action: Private, Channel: channel}, r) || s.nodes[r].Load == nil {
		return d
	}
	if s.omitted(r, omit) {
		d.Reason = "excluded"
		return d
	}
	d.Allowed, d.Reason = true, ""
	return d
}

// PrivateDecisionsTx preserves request order for a partial selection and
// reuses the same test at dispatch, during the run and before commit.
func (g *Gate) PrivateDecisionsTx(ctx context.Context, tx *sql.Tx, version, channel string, refs []Ref, omit func(Ref) bool) ([]Decision, error) {
	return g.ChatDecisionsTx(ctx, tx, version, Request{Action: Private, Channel: channel}, refs, omit)
}

// ChatDecisionsTx intersects owner read, model processing and every audience member before loading a fragment.
func (g *Gate) ChatDecisionsTx(ctx context.Context, tx *sql.Tx, version string, q Request, refs []Ref, omit func(Ref) bool) ([]Decision, error) {
	s, e := g.snapshotAt(ctx, tx)
	if e != nil || s.version != version || omit == nil || q.Action != Private && q.Action != Report {
		return nil, ErrRestricted
	}
	out := make([]Decision, len(refs))
	for j, r := range refs {
		out[j] = s.privateDecision(q.Channel, r, omit)
		if !s.allowed(q, r) {
			out[j] = Decision{Version: version, Reason: "restricted"}
		}
	}
	return out, nil
}

// MatchPrivate evaluates relevance only on host-authorized fragments. Callers
// get references, never payloads. Dispatch still requires ProcessAt.
func (o *Owner) MatchPrivate(ctx context.Context, version, channel string, refs []Ref, omit func(Ref) bool, score func(string) int) ([]Ref, error) {
	return o.MatchChat(ctx, version, Request{Action: Private, Channel: channel}, refs, omit, score)
}
func (o *Owner) MatchChat(ctx context.Context, version string, q Request, refs []Ref, omit func(Ref) bool, score func(string) int) ([]Ref, error) {
	if q.Action != Private && q.Action != Report {
		return nil, ErrRestricted
	}
	type match struct {
		ref   Ref
		score int
	}
	var found []match
	err := o.with(ctx, false, func(s *snapshot) error {
		if version != s.version {
			return ErrRestricted
		}
		for _, r := range refs {
			if !s.privateDecision(q.Channel, r, omit).Allowed || !s.allowed(q, r) {
				continue
			}
			n := s.nodes[r]
			text, e := n.Load()
			if e != nil {
				return e
			}
			if v := score(text); v > 0 {
				found = append(found, match{r, v})
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(found, func(a, b match) int { return b.score - a.score })
	out := make([]Ref, len(found))
	for j, m := range found {
		out[j] = m.ref
	}
	return out, nil
}

func (s *snapshot) omitted(r Ref, omit func(Ref) bool) bool {
	n := s.nodes[r]
	return omit(r) || n.Parent != nil && s.omitted(*n.Parent, omit) || slices.ContainsFunc(n.Sources, func(source Ref) bool { return s.omitted(source, omit) })
}

// LocalReaderTx keeps owner search and all recursive source checks on one
// snapshot. The returned predicate must not escape the transaction.
func (g *Gate) LocalReaderTx(ctx context.Context, tx *sql.Tx, omit func(Ref) bool) (func(Ref) bool, string, error) {
	s, err := g.snapshotAt(ctx, tx)
	if err != nil {
		return nil, "", err
	}
	return func(r Ref) bool { return s.allowed(Request{Action: Read}, r) && !s.omitted(r, omit) }, s.version, nil
}

// HistoryReaderTx verifies each original fragment on one live policy snapshot.
// A retired or currently unselectable fragment invalidates its derived answer.
func (g *Gate) HistoryReaderTx(ctx context.Context, tx *sql.Tx, channel string) (func([]Ref) bool, error) {
	s, e := g.snapshotAt(ctx, tx)
	if e != nil {
		return nil, e
	}
	return func(refs []Ref) bool {
		for _, r := range refs {
			if !s.privateDecision(channel, r, func(Ref) bool { return false }).Allowed {
				return false
			}
		}
		return true
	}, nil
}
