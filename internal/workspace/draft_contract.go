package workspace

import (
	"database/sql"
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// Only the one-use preview holds plaintext. The revision ledger binds each
// required excerpt to its original input position or authorized source.
type draftPlan struct {
	clarification string
	lookup        *modelLookup
	quotes        []string
	keys          []flowFragmentKey
	queryKey      *flowFragmentKey
	gap           string
}

func isDraft(tx *sql.Tx, q ChatRequest) (bool, error) {
	if q.FlowTask == "" || q.sharedFlow() {
		return q.sharedFlow(), nil
	}
	var draft bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_withdrawal WHERE goal=?1 AND revision<=?2
 UNION ALL SELECT 1 FROM chat_draft WHERE goal=?1 AND revision<=?2)`, q.FlowTask, q.FlowRevision).Scan(&draft)
	return draft, err
}

func (in scopeInput) bindDraft(keys []flowFragmentKey, answer scopeAnswer, query json.RawMessage, facts []factQuote) (draftPlan, error) {
	var plan draftPlan
	fail := func() (draftPlan, error) { return draftPlan{}, access.ErrRestricted }
	if len(query) == 0 || facts == nil || len(facts) > 64 || len(keys) != len(in.Fragments) {
		return fail()
	}
	keyFor := func(v factQuote, inputOnly bool) (flowFragmentKey, bool) {
		for i, f := range in.Fragments {
			if f.ID != v.ID {
				continue
			}
			if f.Denied || !required(v.Quote, 256) || strings.TrimSpace(v.Quote) != v.Quote || strings.ContainsAny(v.Quote, "\r\n") || !strings.Contains(f.Text, v.Quote) {
				break
			}
			if f.Kind == "input" {
				if !slices.Contains(answer.Facts, v) {
					break
				}
			} else if inputOnly || f.Kind != "source" || !slices.Contains(answer.Allow, f.ID) {
				break
			}
			key := keys[i]
			key.QuoteHash = sum([]byte(v.Quote))
			return key, true
		}
		return flowFragmentKey{}, false
	}
	if string(query) != "null" {
		var target factQuote
		if in.AfterLookup || in.ManualOnly || decodeArgs(query, &target) != nil {
			return fail()
		}
		key, ok := keyFor(target, true)
		if !ok {
			return fail()
		}
		plan.lookup = &modelLookup{Scope: "workspace", Query: target.Quote, Purpose: in.Purpose}
		if !plan.lookup.valid() {
			return fail()
		}
		plan.queryKey = &key
	}
	if plan.lookup == nil && len(facts) == 0 {
		return fail()
	}
	for _, v := range facts {
		key, ok := keyFor(v, false)
		if !ok || slices.Contains(plan.keys, key) {
			return fail()
		}
		plan.keys = append(plan.keys, key)
		plan.quotes = append(plan.quotes, v.Quote)
	}
	return plan, nil
}

// A reference label, URL or hidden block cannot satisfy visible coverage.
var nonBody = regexp.MustCompile("(?ms)<!--.*?-->|<[^>]*>|^\\s*\\[[^\\]\\n]+\\]:[^\\n]*|\\[[^\\]\\n]*\\](?:\\([^)]*\\))?|【[^】]*】|\x60[^\x60]*\x60")

func missingFacts(text string, quotes []string) []string {
	body := nonBody.ReplaceAllString(text, " ")
	var missing []string
	for _, quote := range quotes {
		if !strings.Contains(body, quote) {
			missing = append(missing, quote)
		}
	}
	return missing
}

func retainFacts(tx *sql.Tx, q ChatRequest, plan draftPlan) error {
	if q.LookupOf == "" {
		return nil
	}
	var raw string
	if e := tx.QueryRow(`SELECT evidence FROM chat_scope WHERE goal=? AND revision=? AND epoch=? AND run=? AND channel=? AND policy=? AND digest<>'' ORDER BY id DESC LIMIT 1`, q.FlowTask, q.FlowRevision, q.FlowEpoch, q.LookupOf, q.Channel, q.Version).Scan(&raw); e != nil {
		return e
	}
	var prev scopeEvidence
	if json.Unmarshal([]byte(raw), &prev) != nil || prev.Query == nil {
		return access.ErrRestricted
	}
	for _, key := range prev.Required {
		if !slices.Contains(plan.keys, key) {
			return access.ErrRestricted
		}
	}
	return nil
}

// A request is not a search result. Persist only counts and state here.
// The parent receipt owns the query and binds it to the policy and audience.
func (a *Agent) draftLookupState(q ChatRequest, state string, found, authorized int) error {
	return a.s.transaction(func(tx *sql.Tx) error {
		if err := checkFlowTurn(tx, q); err != nil {
			return err
		}
		res, err := tx.Exec("UPDATE chat_draft_lookup SET state=?,found=?,authorized=? WHERE task=?", state, found, authorized, q.LookupOf)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return access.ErrRestricted
		}
		return nil
	})
}

func (p *draftPlan) lookupResult(found, authorized int, incomplete bool) string {
	switch {
	case incomplete:
		p.gap = "补查结果不完整，请核对资料。"
		return "partial"
	case found == 0:
		p.gap = "本次查询没有匹配资料，请核对查询目标。"
		return "empty"
	case authorized == 0:
		p.gap = "尚无可用于成稿的查询依据。"
		return "unverified"
	default:
		return "complete"
	}
}
