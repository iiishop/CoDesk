package workspace

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// Two distinct live identities suffice to disprove uniqueness. Keep only
// their matching field references, never labels or an unpaged result count.
// The zero value distinguishes receipts written before this check existed.
type rosterScope struct {
	Checked bool          `json:"checked"`
	Via     [2]access.Ref `json:"via"`
}

func (scope *rosterScope) add(via access.Ref) {
	for i, ref := range scope.Via {
		if ref.ID == via.ID {
			return
		}
		if ref.ID == "" {
			scope.Via[i] = via
			return
		}
	}
}

// A full name can also match longer organization names. Keep search results
// and counts intact. For drawing only, require a unique canonical name in
// the authorized set, requested by the model and independently present in
// the user's own question. Never resolve an alias collision by preference.
func rosterCandidates(question, query string, matches []identityMatch) rosterScope {
	scope := rosterScope{Checked: true}
	term := normalized(query)
	var exact access.Ref
	var longer []string
	aliasMatch := false
	for _, m := range matches {
		if m.entity.Kind != "organization" {
			continue
		}
		scope.add(m.via)
		if m.via.Part != "name" {
			aliasMatch = true
			continue
		}
		name := normalized(m.entity.Name)
		if name == term {
			if exact.ID != "" {
				return scope
			}
			exact = m.via
		} else {
			longer = append(longer, name)
		}
	}
	if aliasMatch || scope.Via[1].ID == "" || exact.ID == "" || term == "" {
		return scope
	}
	// A name embedded in a branch name is not a separate mention. Require
	// an independent statement for the short name when both are discussed.
	for _, statement := range strings.FieldsFunc(question, func(r rune) bool { return strings.ContainsRune("。！？!?;；\n", r) }) {
		text := normalized(statement)
		if strings.Contains(text, term) && !slices.ContainsFunc(longer, func(name string) bool { return strings.Contains(text, name) }) {
			scope.Via = [2]access.Ref{exact}
			break
		}
	}
	return scope
}

// Only the server's predecessor links continue the same user question.
// Neither a refined search term nor a retry constitutes a user selection.
func (s *Service) rosterTarget(tx *sql.Tx, q ChatRequest, used modelLookup, page *lookupPage) (access.Ref, error) {
	var refs []access.Ref
	var target access.Ref
	ambiguous := false
	task := q.LookupOf + q.ReviewOf
	seen := map[string]bool{}
	for {
		if used.Scope == "workspace" {
			if page == nil || !page.Roster.Checked {
				return access.Ref{}, errClarify
			}
			for _, via := range page.Roster.Via {
				if via.ID == "" {
					continue
				}
				name := via
				name.Part = "name"
				refs = append(refs, name, via)
				if target.ID != "" && target != name {
					ambiguous = true
				}
				target = name
			}
		}
		if task == "" {
			break
		}
		if seen[task] {
			return access.Ref{}, errClarify
		}
		seen[task] = true
		var raw string
		var saved chatSelection
		err := tx.QueryRow(`SELECT coalesce(v.previous,''), c.ids FROM agent_chat_review v
 JOIN agent_chat_receipt r ON r.task=v.task JOIN agent_context c ON c.task=v.task
 WHERE v.task=? AND v.question_hash=? AND r.session=? AND r.channel=? AND r.version=?
 AND r.state='completed' AND r.batch IS NULL AND v.outcome IN ('lookup','retry')`,
			task, sum([]byte(q.Question)), q.SessionID, q.Channel, q.Version).Scan(&task, &raw)
		if err != nil || json.Unmarshal([]byte(raw), &saved) != nil || !sameChatTarget(saved.AudienceTarget, q.AudienceTarget) || !slices.Equal(saved.Audience, q.Audience) {
			return access.Ref{}, errClarify
		}
		used, page = saved.Used, saved.Page
	}
	if len(refs) > 0 {
		gate := access.New(s.db, adapters(), access.Channel{ID: q.Channel}).Decisions()
		ds, e := gate.ChatDecisionsTx(s.ctx, tx, q.Version, q.processing(), refs, func(r access.Ref) bool { return excluded(q.Excluded, r) })
		if e != nil || slices.ContainsFunc(ds, func(d access.Decision) bool { return !d.Allowed }) {
			return access.Ref{}, errClarify
		}
	}
	if ambiguous {
		return access.Ref{}, errRosterChoice
	}
	return target, nil
}
