package workspace

import (
	"database/sql"
	"fmt"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// A project relation narrows relevance. It grants no permission to process
// either endpoint. Only already authorized fragment IDs can enter the plan.
func (a *Agent) projectRecall(q ChatRequest, lookup modelLookup, candidates []access.Ref, bindings []AccessBinding, o *access.Owner) (out []access.Ref, incomplete bool, err error) {
	question := normalized(lookup.Query)
	err = a.s.readRecall(func(read *recallRead) error {
		tx := read.tx
		check := q
		check.Sources = append(slices.Clone(q.Sources), candidates...)
		ds, e := a.privateDecisions(tx, check, o)
		if e != nil {
			return e
		}
		var allowed, manual, matches []access.Ref
		for j, decision := range ds {
			if !decision.Allowed {
				continue
			}
			r := check.Sources[j]
			allowed = append(allowed, r)
			if r.Kind != "field" || r.Part != "name" {
				continue
			}
			var name string
			e := tx.QueryRow("SELECT name FROM entity WHERE id=? AND revision=? AND kind='project' AND deleted=0 AND redirect_to IS NULL", r.ID, r.Revision).Scan(&name)
			if e == sql.ErrNoRows {
				continue
			}
			if e != nil {
				return e
			}
			if j < len(q.Sources) {
				manual = append(manual, r)
			} else if question == normalized(name) {
				matches = append(matches, r)
			}
		}
		if len(manual) > 0 {
			matches = manual
		}
		if len(matches) == 0 {
			return nil
		}
		if len(matches) > 1 {
			incomplete = true
			return nil
		}
		project := matches[0]
		if len(manual) == 0 {
			out = append(out, project)
		}
		rows, e := tx.Query(`SELECT target_kind,target_id,target_revision,role FROM object_link
 WHERE source_kind='entity' AND source_id=?1 AND source_revision=?2
 UNION SELECT source_kind,source_id,source_revision,role FROM object_link
 WHERE target_kind='entity' AND target_id=?1 AND target_revision=?2 ORDER BY 1,2,3,4`, project.ID, project.Revision)
		if e != nil {
			return e
		}
		type edge struct {
			Ref
			role string
		}
		edges, e := collect(rows, func(row *sql.Rows) (v edge, err error) { err = row.Scan(&v.Kind, &v.ID, &v.Revision, &v.role); return })
		if e != nil {
			return e
		}
		parties := make(map[access.Ref][2]string)
		has := func(k string) bool { return slices.Contains(lookup.Kinds, k) }
		promises := has("commitments")
		meetings := has("meetings")
		work := has("work") || has("waits")
		latest := ""
		if lookup.Latest {
			var last string
			for _, link := range edges {
				if link.Kind != "exchange" || !slices.Contains(allowed, access.Ref{Kind: "exchange", ID: link.ID, Revision: link.Revision}) {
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
					if has("people") {
						var from, to string
						if e := tx.QueryRow("SELECT promisor_id,promisee_id FROM commitment WHERE id=? AND revision=? AND deleted=0", r.ID, r.Revision).Scan(&from, &to); e != nil {
							return e
						}
						parties[r] = [2]string{from, to}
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
				if !slices.Contains(q.Sources, r) && !slices.Contains(out, r) {
					out = append(out, r)
				}
			}
		}
		names := map[string]access.Ref{}
		for _, r := range allowed {
			if r.Kind == "field" && r.Part == "name" && !slices.Contains(q.Sources, r) {
				names[r.ID] = r
			}
		}
		out, incomplete = projectPage(out, parties, names, lookup.Offset, min(8, 32-len(q.Sources)-len(q.Inputs)))
		return nil
	})
	return
}

// The model advances project pages in steps of eight. Keep a commitment
// and its authorized names on one page, even when that leaves empty slots.
// A shared name occurs once per page, never as a detached hit on a later page.
func projectPage(hits []access.Ref, parties map[access.Ref][2]string, names map[string]access.Ref, offset, limit int) ([]access.Ref, bool) {
	// A partial offset starts after that many primary hits. Only
	// complete pages can be skipped without splitting a role group.
	hits = hits[min(offset%8, len(hits)):]
	page := 0
	var out []access.Ref
	for _, hit := range hits {
		group := []access.Ref{hit}
		for _, id := range parties[hit] {
			if name, ok := names[id]; ok && !slices.Contains(group, name) {
				group = append(group, name)
			}
		}
		appendGroup := func(dst []access.Ref) []access.Ref {
			for _, r := range group {
				if !slices.Contains(dst, r) {
					dst = append(dst, r)
				}
			}
			return dst
		}
		next := appendGroup(out)
		if len(next) > limit {
			if page == offset/8 {
				return out, true
			}
			page++
			next = group
			if len(next) > limit {
				return nil, true
			}
		}
		out = next
	}
	if page < offset/8 {
		return nil, false
	}
	return out, false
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
