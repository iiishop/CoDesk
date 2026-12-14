package workspace

import (
	"database/sql"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// A project relation narrows relevance. It grants no permission to process
// either endpoint. Only already authorized fragment IDs can enter the plan.
func (a *Agent) projectRecall(q ChatRequest, candidates []access.Ref, bindings []AccessBinding, o *access.Owner) (out []access.Ref, scoped, ambiguous bool, err error) {
	question := normalized(q.Question)
	if !strings.Contains(question, "项目") && !slices.ContainsFunc(q.Sources, func(r access.Ref) bool { return r.Kind == "field" && r.Part == "name" }) {
		return
	}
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
			} else if strings.Contains(question, normalized(name)) {
				matches = append(matches, r)
			}
		}
		if len(manual) > 0 {
			matches = manual
		}
		if len(matches) == 0 {
			return nil
		}
		scoped = true
		if len(matches) > 1 {
			ambiguous = true
			return nil
		}
		project := matches[0]
		if len(manual) == 0 {
			out = append(out, project)
		}
		rows, e := tx.Query(`SELECT target_kind,target_id,target_revision,role FROM object_link
 WHERE source_kind='entity' AND source_id=?1 AND source_revision=?2
 UNION SELECT source_kind,source_id,source_revision,role FROM object_link
 WHERE target_kind='entity' AND target_id=?1 AND target_revision=?2`, project.ID, project.Revision)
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
		people := map[string]bool{}
		mentions := func(terms ...string) bool {
			return slices.ContainsFunc(terms, func(s string) bool { return strings.Contains(question, s) })
		}
		promises := mentions("答应", "约定", "承诺", "承办")
		meetings := mentions("会上", "会议", "开会", "纪要", "交流")
		work := mentions("事项", "工作", "交办", "任务", "回复", "进度")
		latest := ""
		if meetings && mentions("上次", "最近", "最新") {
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
					if mentions("谁", "人员", "负责人") {
						var from, to string
						if e := tx.QueryRow("SELECT promisor_id,promisee_id FROM commitment WHERE id=? AND revision=? AND deleted=0", r.ID, r.Revision).Scan(&from, &to); e != nil {
							return e
						}
						people[from], people[to] = true, true
					}
				case "exchange":
					if !meetings || r.Kind != "exchange" || latest != "" && r.ID != latest {
						continue
					}
				case "work_item":
					if !work || !(r.Kind == "work_field" && r.Part == "title" || r.Kind == "work_wait" && mentions("回复", "等", "等待")) {
						continue
					}
				case "document":
					// Project-level evidence is not a request for the entire document.
					// Restrict expansion to separately granted paragraphs.
					if !slices.ContainsFunc(bindings, func(b AccessBinding) bool { return b.Ref == r }) {
						continue
					}
					if r.Kind != "paragraph" || link.role != "evidence" || !(meetings || promises || mentions("文档", "证据")) {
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
		for _, r := range allowed {
			if r.Kind == "field" && r.Part == "name" && people[r.ID] && !slices.Contains(q.Sources, r) {
				out = append(out, r)
			}
		}
		return nil
	})
	return
}
