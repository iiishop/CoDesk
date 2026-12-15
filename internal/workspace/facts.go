package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// One identity per live head. Aliases are evidence for a match, never
// independent objects. Local readers can follow redirects. Model readers
// must have a current, resolvable grant for each matching fragment.
const identityIndex = canonicalCTE + `, identities AS (
 SELECT id,revision,kind,name,'name' part,name value FROM entity
 WHERE deleted=0 AND redirect_to IS NULL
 UNION ALL
 SELECT e.id,e.revision,e.kind,e.name,'alias/'||a.rowid,a.alias FROM entity_alias a
 JOIN canonical c ON a.entity_id=c.original JOIN entity e ON e.id=c.canonical
 WHERE (a.valid_from='' OR a.valid_from<=?1) AND (a.valid_to='' OR a.valid_to>?1)
)`

type identityMatch struct {
	entity Entity
	via    access.Ref
}

func nameRef(r Ref) access.Ref {
	return access.Ref{Kind: "field", ID: r.ID, Revision: r.Revision, Part: "name"}
}

// Zero value is deny-all. Only owner-facing entry points opt in to local reads.
type factAccess struct {
	owner   bool
	allowed []access.Ref
}

// Compare one name or active alias at a time. Whitespace normalization
// must never bridge two aliases or unrelated profile fields.
func identityMatcher(term string, exact bool) func(string) bool {
	term = normalized(term)
	return func(value string) bool {
		v := normalized(value)
		return v == term || (!exact && strings.Contains(v, term))
	}
}

func identities(tx *sql.Tx, term string, kinds []string, exact bool, visibility factAccess) (out []identityMatch, err error) {
	// Restrict the input relation before matching. Never consult the owner
	// search projection (which also contains contacts, notes and old jobs).
	query := identityIndex
	args := []any{now()}
	if !visibility.owner {
		raw, e := json.Marshal(visibility.allowed)
		if e != nil {
			return nil, e
		}
		args = append(args, string(raw))
		query += `, permitted AS MATERIALIZED (
    SELECT value->>'$.id' id,value->>'$.revision' rev,value->>'$.part' part FROM json_each(?2)
    WHERE value->>'$.kind'='field'
  ), visible AS (SELECT i.* FROM identities i JOIN permitted p ON i.id=p.id AND i.revision=p.rev AND i.part=p.part
    JOIN permitted n ON n.id=i.id AND n.rev=i.revision AND n.part='name')`
	} else {
		query += ", visible AS (SELECT * FROM identities)"
	}
	rows, e := tx.Query(query+" SELECT id,revision,kind,name,part,value FROM visible ORDER BY name,id,part='name' DESC, length(value),part", args...)
	if e != nil {
		return nil, e
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	matches := identityMatcher(term, exact)
	last := ""
	for rows.Next() {
		var h identityMatch
		var part, value string
		h.entity.Ref.Kind = "entity"
		if e = rows.Scan(&h.entity.Ref.ID, &h.entity.Ref.Revision, &h.entity.Kind, &h.entity.Name, &part, &value); e != nil {
			return nil, e
		}
		if last == h.entity.Ref.ID || len(kinds) > 0 && !slices.Contains(kinds, h.entity.Kind) {
			continue
		}
		if !matches(value) {
			continue
		}
		h.via = nameRef(h.entity.Ref)
		h.via.Part = part
		last = h.entity.Ref.ID
		out = append(out, h)
	}
	return out, rows.Err()
}

// QueryEntities is the owner's unpaged name/alias lookup for directory
// filters and mentions. A result is never a ticket to send a profile.
func (s *Service) QueryEntities(kind, query string) (out []Entity, err error) {
	if len(query) > 256 || strings.ContainsRune(query, 0) {
		return nil, ErrConflict
	}
	var kinds []string
	if kind != "" {
		kinds = []string{kind}
	}
	err = s.transaction(func(tx *sql.Tx) error {
		hits, e := identities(tx, query, kinds, false, factAccess{owner: true})
		if e != nil {
			return e
		}
		for _, h := range hits {
			if e = s.loadProfile(tx, &h.entity); e != nil {
				return e
			}
			out = append(out, h.entity)
		}
		return nil
	})
	return
}

func (a *Agent) allowedFacts(tx *sql.Tx, q ChatRequest, candidates []access.Ref, o *access.Owner) ([]access.Ref, error) {
	q.Sources = append(slices.Clone(q.Sources), candidates...)
	ds, e := a.privateDecisions(tx, q, o)
	if e != nil {
		return nil, e
	}
	allowed := make([]access.Ref, 0, len(ds))
	for i, d := range ds {
		if d.Allowed {
			allowed = append(allowed, q.Sources[i])
		}
	}
	return allowed, nil
}

var errWorkChoice = errors.New("multiple authorized work items have this title")

// An exact work title can anchor its own independently authorized goal.
// Match only eligible titles, before paging. Never join a fuzzy text hit,
// an acceptance field or a different revision to a named work item.
func (a *Agent) namedWork(q ChatRequest, lookup modelLookup, allowed []access.Ref, o *access.Owner) (access.Ref, error) {
	if len(q.Audience) > 0 || len(lookup.Kinds) > 0 && !slices.Contains(lookup.Kinds, "work_field") {
		return access.Ref{}, nil
	}
	var titles []access.Ref
	for _, r := range allowed {
		if r.Kind == "work_field" && r.Part == "title" {
			titles = append(titles, r)
		}
	}
	if len(titles) == 0 {
		return access.Ref{}, nil
	}
	exact := identityMatcher(lookup.Query, true)
	matches, e := o.MatchChat(a.s.ctx, q.Version, q.processing(), titles, func(r access.Ref) bool { return excluded(q.Excluded, r) }, func(text string) int {
		if exact(text) {
			return 1
		}
		return 0
	})
	if e != nil || len(matches) == 0 {
		return access.Ref{}, e
	}
	if len(matches) > 1 {
		return access.Ref{}, errWorkChoice
	}
	return matches[0], nil
}

func (a *Agent) workspaceFacts(q ChatRequest, l modelLookup, candidates []access.Ref, o *access.Owner, ch access.Channel) ([]access.Ref, lookupPage, error) {
	groups := map[access.Ref][]access.Ref{}
	var hits []access.Ref
	var fragments, allowedWork []access.Ref
	types := map[access.Ref]string{}
	var roster rosterScope
	employers := map[access.Ref]bool{}
	field := adapters()["field"]
	err := a.s.readRecall(func(read *recallRead) error {
		tx := read.tx
		allowed, e := a.allowedFacts(tx, q, candidates, o)
		if e != nil {
			return e
		}
		// Edge-only queries use matching names as anchors, without
		// returning disconnected identities or counting them as results.
		var kinds []string
		for _, k := range l.Kinds {
			switch k {
			case "organization", "person", "team", "topic", "project":
				kinds = append(kinds, k)
			}
		}
		includeNames := len(kinds) > 0 || len(l.Kinds) == 0
		var matches []identityMatch
		if includeNames || slices.Contains(l.Kinds, "relation") || slices.Contains(l.Kinds, "affiliation") {
			matches, e = identities(tx, l.Query, kinds, false, factAccess{allowed: allowed})
		}
		if e != nil {
			return e
		}

		roster.Checked = true
		for _, m := range matches {
			name := nameRef(m.entity.Ref)
			types[name] = m.entity.Kind
			if m.entity.Kind == "organization" {
				roster.add(m.via)
			}
			if name != m.via {
				groups[name] = []access.Ref{m.via}
			}
			if includeNames && (!slices.Contains(q.Sources, name) || !slices.Contains(q.Sources, m.via)) {
				hits = append(hits, name)
			}
		}
		// Carry the matching alias even if the edge falls on a later page.
		addEdge := func(r access.Ref, endpoints []access.Ref) {
			hits = append(hits, r)
			groups[r] = slices.Clone(endpoints)
			for _, endpoint := range endpoints {
				groups[r] = append(groups[r], groups[endpoint]...)
			}
		}
		for _, r := range allowed {
			if r.Kind == "work_field" {
				allowedWork = append(allowedWork, r)
			}
			if slices.Contains(q.Sources, r) {
				continue
			}
			if r.Kind == "relation" && (len(l.Kinds) == 0 || slices.Contains(l.Kinds, "relation")) {
				endpoints, e := relationNames(tx, r)
				if e != nil {
					return e
				}
				if (types[endpoints[0]] != "" || types[endpoints[1]] != "") && slices.Contains(allowed, endpoints[0]) && slices.Contains(allowed, endpoints[1]) {
					addEdge(r, endpoints)
					continue
				}
			}
			if r.Kind == "field" {
				if r.Part == "name" || strings.HasPrefix(r.Part, "alias/") {
					continue
				}
				if strings.HasPrefix(r.Part, "affiliation/") {
					if len(l.Kinds) > 0 && !slices.Contains(l.Kinds, "affiliation") {
						continue
					}
					n, e := field(a.s.ctx, tx, r)
					if e != nil {
						return e
					}
					for _, endpoint := range n.Sources {
						if types[endpoint] != "" {
							if len(n.Sources) >= 2 {
								employers[n.Sources[1]] = true
							}
							addEdge(r, n.Sources)
							break
						}
					}
					continue
				}
			}
			if len(l.Kinds) == 0 || slices.Contains(l.Kinds, r.Kind) {
				fragments = append(fragments, r)
			}
		}
		return nil
	})
	if err != nil {
		return nil, lookupPage{}, err
	}
	title, e := a.namedWork(q, l, allowedWork, o)
	if e != nil {
		return nil, lookupPage{}, e
	}
	if title.ID != "" {
		fragments = slices.DeleteFunc(fragments, func(r access.Ref) bool { return r.Kind == "work_field" })
		goal := title
		goal.Part = "goal"
		if slices.Contains(allowedWork, goal) && !slices.Contains(q.Sources, goal) {
			groups[title] = []access.Ref{goal}
		}
		if !slices.Contains(q.Sources, title) || len(groups[title]) > 0 {
			hits = append(hits, title)
		}
	}
	if len(fragments) > 0 {
		more, e := a.recallChat(q, l.Query, fragments, o)
		if e != nil {
			return nil, lookupPage{}, e
		}
		hits = append(hits, more...)
	}
	refs, page, err := a.recallPage(q, l, o, ch, hits, groups)
	if len(q.Sources) == 0 && len(refs) == 1 {
		page.Single = types[refs[0]]
	}
	// Count only identities whose name and matching field are both
	// present in this authorized page. Full text and other endpoints are
	// evidence, never additional matches.
	if err == nil {
		visible := append(slices.Clone(q.Sources), refs...)
		counts := map[string]int{}
		for name, kind := range types {
			via := groups[name]
			if slices.Contains(visible, name) && (len(via) == 0 || slices.Contains(visible, via[0])) {
				counts[kind]++
			}
		}
		// Only expose positions in this exact, authorized input. A person
		// lookup can also supply their employer as an affiliation endpoint.
		for i, r := range visible {
			if types[r] == "organization" || employers[r] && roster.Via[0].ID == "" {
				roster.Positions |= uint64(1) << i
			}
		}
		page.Roster = roster
		page.Organizations = counts["organization"]
		for _, kind := range []string{"organization", "person", "team", "project", "topic"} {
			if n := counts[kind]; n > 0 {
				page.Matches += fmt.Sprintf(" %s%d", entityLabel(kind), n)
			}
		}
		if page.Matches != "" {
			page.Matches = " 本页按正名或别名匹配的对象数（已去重）" + page.Matches + "。"
		}
	}
	return refs, page, err
}

func entityLabel(kind string) string {
	return map[string]string{"organization": "组织", "person": "人员", "team": "部门", "topic": "主题", "project": "项目"}[kind]
}

// A title and goal can answer as a single item only within one revision.
func workPair(refs []access.Ref) bool {
	if len(refs) != 2 || refs[0].Kind != "work_field" || refs[0].Part != "title" {
		return false
	}
	goal := refs[0]
	goal.Part = "goal"
	return refs[1] == goal
}

// Annotate only positions in this page. No raw IDs, label lookups for
// hidden endpoints, or implicit references to previous pages.
func (s *Service) factParts(scope string, refs []access.Ref, raw []string) ([]string, error) {
	parts, err := s.commitmentParts(refs, raw)
	if err != nil || scope != "workspace" && scope != "project" {
		return parts, err
	}
	out := slices.Clone(parts)
	if scope == "workspace" && workPair(refs) {
		for i := range out {
			out[i] = fmt.Sprintf("来源%d：%s", i+1, out[i])
		}
		return out, nil
	}
	field := adapters()["field"]
	err = s.readRecall(func(read *recallRead) error {
		for i, r := range refs {
			if r.Kind == "relation" {
				endpoints, e := relationNames(read.tx, r)
				if e != nil {
					return e
				}
				from, to := slices.Index(refs, endpoints[0]), slices.Index(refs, endpoints[1])
				if from >= 0 && to >= 0 {
					out[i] += fmt.Sprintf("（来源 %d 是来源 %d 的上述关系方）", to+1, from+1)
				}
			}
			if r.Kind != "field" {
				continue
			}
			switch {
			case r.Part == "name" && scope == "workspace" && len(refs) > 1:
				var kind string
				if e := read.tx.QueryRow("SELECT kind FROM entity WHERE id=? AND revision=? AND deleted=0 AND redirect_to IS NULL", r.ID, r.Revision).Scan(&kind); e != nil {
					return e
				}
				label := entityLabel(kind)
				for j, other := range refs {
					if other.ID == r.ID && other.Kind == "field" && strings.HasPrefix(other.Part, "alias/") {
						label += fmt.Sprintf("，别名见来源 %d：%s", j+1, raw[j])
					}
				}
				out[i] += "（" + label + "）"
				if kind == "organization" {
					out[i] += fmt.Sprintf("[来源%d]", i+1)
				}
			case strings.HasPrefix(r.Part, "affiliation/"):
				n, e := field(s.ctx, read.tx, r)
				if e != nil || n.Load == nil {
					return access.ErrRestricted
				}
				if scope == "workspace" {
					out[i] = fmt.Sprintf("[来源%d] %s", i+1, out[i])
				}
				for j, endpoint := range n.Sources {
					if pos := slices.Index(refs, endpoint); pos >= 0 {
						out[i] += fmt.Sprintf("（%s见来源 %d：%s）", []string{"人员", "组织", "部门"}[j], pos+1, raw[pos])
					}
				}
			}
		}
		return nil
	})
	return out, err
}

func relationNames(tx *sql.Tx, r access.Ref) ([]access.Ref, error) {
	var from, to Ref
	err := tx.QueryRow("SELECT source_id,source_revision,target_id,target_revision FROM active_organization_relation WHERE id=? AND revision=?", r.ID, r.Revision).Scan(&from.ID, &from.Revision, &to.ID, &to.Revision)
	return []access.Ref{nameRef(from), nameRef(to)}, err
}
