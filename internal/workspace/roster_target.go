package workspace

import (
	"database/sql"
	"encoding/json"
	"slices"

	"github.com/iiishop/CoDesk/internal/access"
)

// Two distinct live identities suffice to disprove uniqueness. Keep only
// their matching field references, never labels or an unpaged result count.
// The zero value distinguishes receipts written before this check existed.
type rosterScope struct {
	Checked   bool          `json:"checkedSelection"`
	Positions uint64        `json:"positions,omitempty"`
	Via       [2]access.Ref `json:"via"`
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

// Source numbers are scoped to the signed input of one turn. Earlier
// lookups supply permission witnesses only, never a default target.
// Only the server's predecessor links continue the same user question.
// Neither a refined search term nor a retry constitutes a user selection.
func (s *Service) rosterTarget(tx *sql.Tx, q ChatRequest, used modelLookup, page *lookupPage, source int) (access.Ref, error) {
	var refs []access.Ref
	current := page
	workspace := used.Scope == "workspace"
	if len(q.Audience) != 0 {
		return access.Ref{}, errClarify
	}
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
	if !workspace && source == 0 && len(q.Sources) == 0 {
		return access.Ref{}, nil
	}
	if source < 1 || source > len(q.Sources) {
		if len(refs) > 0 && slices.ContainsFunc(refs, func(r access.Ref) bool { return r.ID != refs[0].ID }) {
			return access.Ref{}, errRosterChoice
		}
		return access.Ref{}, errClarify
	}
	target := q.Sources[source-1]
	if target.Kind != "field" || target.Part != "name" || workspace && (current == nil || current.Roster.Positions&(uint64(1)<<(source-1)) == 0) {
		return access.Ref{}, errClarify
	}
	var organization bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM entity WHERE id=? AND revision=? AND kind='organization' AND deleted=0 AND redirect_to IS NULL)`, target.ID, target.Revision).Scan(&organization); err != nil {
		return access.Ref{}, err
	}
	if !organization {
		return access.Ref{}, errClarify
	}
	return target, nil
}

// A later question supersedes an unconfirmed suggestion. Follow server
// links back to the original user turn, including late lookup responses.
// A committed receipt is independent of later chat activity.
func currentDrawing(tx *sql.Tx, task string) error {
	var valid bool
	err := tx.QueryRow(`WITH RECURSIVE chain(task,previous) AS (
 SELECT task,previous FROM agent_chat_review WHERE task=?1
 UNION SELECT v.task,v.previous FROM agent_chat_review v JOIN chain c ON c.previous=v.task
 )
 SELECT EXISTS(SELECT 1 FROM chain c JOIN agent_chat_receipt root ON root.task=c.task
 WHERE c.previous IS NULL AND NOT EXISTS(
 SELECT 1 FROM agent_chat_receipt later WHERE later.session=root.session AND later.rowid>root.rowid
 AND later.task NOT IN (SELECT task FROM chain))
 AND NOT EXISTS(SELECT 1 FROM agent_chat_message next
 WHERE next.session=root.session AND next.sender='user'
 AND next.seq>(SELECT min(seq) FROM agent_chat_message m WHERE m.session=root.session AND m.task=root.task AND m.sender='user')
 AND next.task NOT IN (SELECT task FROM chain)))`, task).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return access.ErrRestricted
	}
	return nil
}
