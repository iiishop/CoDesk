package workspace

import (
	"database/sql"
	"fmt"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// Normalize both directions. Live versions are only for checking visibility
// and freshness. A single stored edge must pin BOTH current endpoints, even
// if the same role was also linked in reverse at a different time.
const projectLinks = `edges(project,pr,kind,id,rev,role) AS (
 SELECT source_id,source_revision,target_kind,target_id,target_revision,role FROM object_link WHERE source_kind='entity'
 UNION ALL SELECT target_id,target_revision,source_kind,source_id,source_revision,role FROM object_link WHERE target_kind='entity'
), heads(kind,id,revision) AS (
 SELECT 'work_item',id,revision FROM work_item WHERE deleted=0
 UNION ALL SELECT 'commitment',id,revision FROM commitment WHERE deleted=0
 UNION ALL SELECT 'exchange',id,revision FROM exchange WHERE deleted=0
 UNION ALL SELECT 'document',id,revision FROM document WHERE deleted=0
), links AS (
 SELECT p.id project,p.revision pr,h.kind,h.id,h.revision,l.role,
        max(p.revision=l.pr AND h.revision=l.rev)=0 stale
 FROM edges l JOIN entity p ON p.id=l.project JOIN heads h ON h.kind=l.kind AND h.id=l.id
 WHERE p.kind='project' AND p.deleted=0 AND p.redirect_to IS NULL
 GROUP BY p.id,h.kind,h.id,l.role
)`

// A project relation narrows relevance. It grants no permission to process
// either endpoint. Only already authorized fragment IDs can enter the plan.
func (a *Agent) projectRecall(q ChatRequest, lookup modelLookup, candidates []access.Ref, bindings []AccessBinding, o *access.Owner, ch access.Channel) (out []access.Ref, state lookupPage, err error) {
	groups := map[access.Ref][]access.Ref{}
	err = a.s.readRecall(func(read *recallRead) error {
		tx := read.tx
		allowed, e := a.allowedFacts(tx, q, candidates, o)
		if e != nil {
			return e
		}
		manual, e := identities(tx, "", []string{"project"}, false, factAccess{allowed: q.Sources})
		if e != nil {
			return e
		}
		matches := manual
		if len(matches) == 0 {
			matches, e = identities(tx, lookup.Query, []string{"project"}, true, factAccess{allowed: allowed})
			if e != nil {
				return e
			}
		}
		if len(matches) == 0 {
			return nil
		}
		if len(matches) > 1 {
			state.Gap = true
			return nil
		}
		project := nameRef(matches[0].entity.Ref)
		if len(manual) == 0 {
			out = append(out, project)
			if via := matches[0].via; via != project {
				groups[project] = []access.Ref{via}
			}
		}
		names := map[string]access.Ref{}
		for _, r := range allowed {
			if r.Kind == "field" && r.Part == "name" {
				names[r.ID] = r
			}
		}
		rows, e := tx.Query("WITH "+projectLinks+` SELECT kind,id,revision,role,stale FROM links
 WHERE project=? AND pr=? ORDER BY 1,2,3,4`, project.ID, project.Revision)
		if e != nil {
			return e
		}
		type edge struct {
			Ref
			role  string
			stale bool
		}
		edges, e := collect(rows, func(row *sql.Rows) (v edge, err error) {
			err = row.Scan(&v.Kind, &v.ID, &v.Revision, &v.role, &v.stale)
			return
		})
		if e != nil {
			return e
		}

		has := func(k string) bool { return slices.Contains(lookup.Kinds, k) }
		promises := has("commitments")
		meetings := has("meetings")
		work := has("work") || has("waits")
		latest := ""
		if lookup.Latest && (meetings || promises) {
			var last string
			for _, link := range edges {
				if link.Kind != "exchange" || !slices.Contains(allowed, access.Ref{Kind: "exchange", ID: link.ID, Revision: link.Revision}) {
					continue
				}
				if link.stale {
					state.Gap = true
					continue
				}
				var when string
				if err := tx.QueryRow("SELECT coalesce(strftime('%Y-%m-%dT%H:%M:%f',occurred_at),'') FROM exchange WHERE id=? AND revision=? AND deleted=0", link.ID, link.Revision).Scan(&when); err != nil {
					return err
				}
				if when != "" && when > last {
					latest, last = link.ID, when
				}
			}
		}
		for _, link := range edges {
			for _, r := range allowed {
				if r.ID != link.ID || r.Revision != link.Revision {
					continue
				}
				switch link.Kind {
				case "commitment":
					if !promises || r.Kind != "commitment" {
						continue
					}
					var status, meeting string
					if e := tx.QueryRow("SELECT status,coalesce(exchange_id,'') FROM commitment WHERE id=? AND revision=? AND deleted=0", r.ID, r.Revision).Scan(&status, &meeting); e != nil {
						return e
					}
					if status != "agreed" && status != "fulfilled" || latest != "" && meeting != latest {
						continue
					}
					if has("people") && !link.stale {
						var from, to string
						if e := tx.QueryRow("SELECT promisor_id,promisee_id FROM commitment WHERE id=? AND revision=? AND deleted=0", r.ID, r.Revision).Scan(&from, &to); e != nil {
							return e
						}
						for _, id := range []string{from, to} {
							if n, ok := names[id]; ok {
								groups[r] = append(groups[r], n)
							}
						}
					}
				case "exchange":
					if !meetings || r.Kind != "exchange" || latest != "" && r.ID != latest {
						continue
					}
				case "work_item":
					if !work || !(r.Kind == "work_field" && r.Part == "title" || r.Kind == "work_wait" && has("waits")) {
						continue
					}
				case "document":
					// Project-level evidence is not a request for the entire document.
					// Restrict expansion to separately granted paragraphs.
					if !slices.ContainsFunc(bindings, func(b AccessBinding) bool { return b.Ref == r }) {
						continue
					}
					if r.Kind != "paragraph" || link.role != "evidence" || !has("documents") {
						continue
					}
				default:
					continue
				}
				// Only a permitted fragment in the requested scope can
				// reveal that a matching link needs explicit renewal.
				if link.stale {
					state.Gap = true
					continue
				}
				if !slices.Contains(q.Sources, r) && !slices.Contains(out, r) {
					out = append(out, r)
				}
			}
		}
		return nil
	})
	if err != nil || len(out) == 0 {
		return
	}
	refs, page, e := a.recallPage(q, lookup, o, ch, out, groups)
	page.Gap = page.Gap || state.Gap
	return refs, page, e
}

// Replay the same greedy packing for skipped pages. Each offset step of eight
// consumes only the primary hits that fit, including their authorized names.
// Measure the encoded request with fixed inputs; optional history yields first.
func (a *Agent) recallPage(q ChatRequest, lookup modelLookup, o *access.Owner, ch access.Channel, hits []access.Ref, groups map[access.Ref][]access.Ref) ([]access.Ref, lookupPage, error) {
	inputs, err := a.inputContext(q)
	if err != nil {
		return nil, lookupPage{}, err
	}

	limit := min(8, 32-len(q.Sources)-len(q.Inputs))
	if limit <= 0 {
		return nil, lookupPage{Gap: len(hits) > 0}, nil
	}
	return packPage(len(hits), lookup.Offset, 8, func(start int) ([]access.Ref, int, error) {
		var refs []access.Ref
		var ends []int
		for _, hit := range hits[start:] {
			group := refs
			for _, ref := range append([]access.Ref{hit}, groups[hit]...) {
				if !slices.Contains(group, ref) && !slices.Contains(q.Sources, ref) {
					group = append(group, ref)
				}
			}
			if len(group) > limit {
				break
			}
			refs = group
			ends = append(ends, len(refs))
		}
		if len(ends) == 0 {
			return nil, 0, nil
		}
		// Load once per candidate page through the normal permission gate.
		// Recompute role labels for each prefix because source indices and
		// the set of commitments attributed to a shared name change.
		all := append(slices.Clone(q.Sources), refs...)
		var raw []string
		_, err := o.ProcessAt(a.s.ctx, q.Version, q.processing(), all, ch, func(parts []string, _ func() bool) (string, error) {
			raw = parts
			return "", nil
		})
		if err != nil {
			return nil, 0, err
		}
		for len(ends) > 0 {
			n := len(q.Sources) + ends[len(ends)-1]
			parts, err := a.s.factParts(lookup.Scope, all[:n], raw[:n])
			if err != nil {
				return nil, 0, err
			}
			if _, err = lookupInput(q, lookup.Scope, parts, inputs); err == nil {
				break
			}
			ends = ends[:len(ends)-1]
		}
		if len(ends) == 0 {
			return nil, 0, nil
		}
		return refs[:ends[len(ends)-1]], len(ends), nil
	})
}

// Link a disclosed name to its approved commitments by one-based source
// position. Never fetch a name, add a source or export a database ID.
// Resolve again on dispatch so the preview hash covers the direction too.
func (s *Service) commitmentParts(refs []access.Ref, parts []string) ([]string, error) {
	if len(refs) != len(parts) {
		return nil, access.ErrRestricted
	}
	names := make(map[string]int)
	var commitments []int
	for i, ref := range refs {
		switch {
		case ref.Kind == "field" && ref.Part == "name" && strings.TrimSpace(parts[i]) != "":
			names[ref.ID] = i
		case ref.Kind == "commitment":
			commitments = append(commitments, i)
		}
	}
	if len(names) == 0 || len(commitments) == 0 {
		return parts, nil
	}
	labels := map[int][]string{}
	err := s.readRecall(func(read *recallRead) error {
		for _, i := range commitments {
			ref := refs[i]
			var from, to string
			if err := read.tx.QueryRow("SELECT promisor_id,promisee_id FROM commitment WHERE id=? AND revision=? AND deleted=0", ref.ID, ref.Revision).Scan(&from, &to); err != nil {
				return access.ErrRestricted
			}
			if j, ok := names[from]; ok {
				labels[j] = append(labels[j], fmt.Sprintf("来源 %d 的承诺方", i+1))
			}
			if j, ok := names[to]; ok {
				labels[j] = append(labels[j], fmt.Sprintf("来源 %d 的受诺方", i+1))
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out := slices.Clone(parts)
	for j, roles := range labels {
		out[j] += "（" + strings.Join(roles, "，") + "）"
	}
	return out, nil
}
