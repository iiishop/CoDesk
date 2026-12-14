package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
	"slices"
	"strings"
)

// Blocked contains zero-based positions, never labels or data for rejected refs.
// A plan with blocked sources has neither a token nor any model payload.
type ChatPlan struct {
	Context    []ChatExcerpt `json:"context,omitempty"`
	Request    ChatRequest   `json:"request"`
	Parts      []string      `json:"parts"`
	Reasons    []string      `json:"reasons"`
	Blocked    []int         `json:"blocked"`
	Incomplete bool          `json:"incomplete"`
}

func chatInput(question string, parts []string, excerpts []ChatExcerpt) (string, error) {
	for _, part := range parts {
		if strings.TrimSpace(part) == "" {
			return "", access.ErrRestricted
		}
	}
	raw, e := json.Marshal(struct {
		Question string        `json:"question"`
		Sources  []string      `json:"sources,omitempty"`
		Context  []ChatExcerpt `json:"context,omitempty"`
	}{question, parts, excerpts})
	if e != nil || len(raw) > 20000 {
		return "", errors.New(evidenceBudgetPrefix + "selected fragments exceed limit")
	}
	return string(raw), nil
}

// A new plan invalidates any previous token, including on partial failure.
func (a *Agent) PlanChat(q ChatRequest) (ChatPlan, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	var plan ChatPlan
	if len(q.Memory) > 0 || !a.validChat(q) || len(q.Excluded) > 128 {
		return plan, access.ErrRestricted
	}
	o, ch, _, err := a.disclosureOwner()
	if err != nil || ch.ID != q.Channel {
		return plan, access.ErrRestricted
	}
	cat, err := a.AccessCatalog()
	if err != nil || cat.Draft.Version != q.Version {
		return plan, access.ErrRestricted
	}
	var decisions []access.Decision
	var retryHash string
	var pairs []capturedMessage
	var originalExclusions []access.Ref
	quotation := asksQuotation(q.Question)
	err = a.s.readRecall(func(r *recallRead) error {
		if q.ReviewOf != "" {
			frozen, e := loadReview(r.tx, q)
			if e != nil {
				return e
			}
			q.Sources, q.Excluded, q.ManualOnly = frozen.sources, frozen.excluded, true
			q.Memory, q.Inputs = frozen.Memory, frozen.Inputs
			retryHash = frozen.inputHash
		}
		originalExclusions = q.Excluded
		var e error
		if !quotation || len(q.Excluded)+len(q.Sources) > 0 {
			pairs, e = capturedMessages(r.tx, q.Channel)
			if e != nil {
				return e
			}
			q.Excluded = mirrorExclusions(q.Excluded, pairs)
		}
		if quotation && len(q.Sources) == 0 {
			return nil
		}
		names, e := nameEvidenceTx(r.tx)
		if e != nil {
			return e
		}
		q.Excluded = append(q.Excluded, names.obsolete...)
		decisions, e = a.privateDecisions(r.tx, q, o)
		return e
	})
	if err != nil {
		return plan, err
	}
	req := access.Request{Action: access.Private, Channel: ch.ID}
	for j, r := range q.Sources {
		if !decisions[j].Allowed || slices.Contains(q.Sources[:j], r) {
			reason := blockedReason(cat.Items, r)
			if slices.Contains(q.Sources[:j], r) {
				reason = "duplicate"
			} else if decisions[j].Reason == "excluded" {
				reason = "excluded"
			}
			plan.Reasons = append(plan.Reasons, reason)
			plan.Blocked = append(plan.Blocked, j)
		}
	}
	if len(plan.Blocked) > 0 {
		return plan, nil
	}
	manual := len(q.Sources)
	if !q.ManualOnly && !quotation {
		for _, pair := range pairs {
			if pair.forgotten {
				q.Excluded = append(q.Excluded, pair.source)
			}
		}
		var candidates []access.Ref
		for _, item := range cat.Items {
			if item.Selectable && !slices.Contains(q.Sources, item.Ref) {
				candidates = append(candidates, item.Ref)
			}
		}
		more, scoped, ambiguous, e := a.projectRecall(q, candidates, cat.Draft.Bindings, o)
		if e == nil && !scoped {
			more, e = a.recallChat(q, candidates, o)
		}
		if ambiguous {
			q.ManualOnly = true
			plan.Incomplete = true
		}
		if e != nil {
			return ChatPlan{}, e
		}
		take := min(len(more), 32-manual-len(q.Inputs), 8)
		plan.Incomplete = plan.Incomplete || take < len(more)
		q.Sources = append(slices.Clone(q.Sources), more[:take]...)
	}
	if len(q.Sources) > 0 {
		_, err = o.ProcessAt(a.s.ctx, q.Version, req, q.Sources, ch, func(parts []string, _ func() bool) (string, error) {
			plan.Parts = parts
			return "", nil
		})
		if err != nil {
			return ChatPlan{}, err
		}
	}
	// Preserve manual positions so the user can remove just the empty
	// source. No data or approval token leaves a blocked preview.
	for j, part := range plan.Parts {
		if strings.TrimSpace(part) == "" {
			if j >= manual {
				return ChatPlan{}, access.ErrRestricted
			}
			plan.Blocked = append(plan.Blocked, j)
			plan.Reasons = append(plan.Reasons, "empty")
		}
	}
	if len(plan.Blocked) > 0 {
		plan.Parts = nil
		return plan, nil
	}
	err = a.s.readRecall(func(r *recallRead) error {
		var e error
		contextQuery := q
		if !q.ManualOnly {
			contextQuery.Excluded = slices.Clone(q.Excluded)
			for _, pair := range pairs {
				if slices.Contains(q.Sources, pair.source) {
					contextQuery.Excluded = append(contextQuery.Excluded, pair.message)
				}
			}
		}
		plan.Context, e = a.chatContext(r.tx, contextQuery, o, q.IncludeHistory && !q.ManualOnly)
		return e
	})
	if err != nil {
		return ChatPlan{}, err
	}
	q.Excluded = originalExclusions
	input, err := chatInput(q.Question, plan.Parts, plan.Context)
	for err != nil && !q.ManualOnly && len(plan.Context) > len(q.Inputs) {
		plan.Context = plan.Context[:len(plan.Context)-1]
		plan.Incomplete = true
		input, err = chatInput(q.Question, plan.Parts, plan.Context)
	}
	if !q.ManualOnly {
		for _, v := range plan.Context[len(q.Inputs):] {
			q.Memory = append(q.Memory, v.ID)
		}
	}
	for err != nil && len(q.Sources) > manual {
		q.Sources = q.Sources[:len(q.Sources)-1]
		plan.Parts = plan.Parts[:len(q.Sources)]
		plan.Incomplete = true
		input, err = chatInput(q.Question, plan.Parts, plan.Context)
	}
	if err != nil {
		return ChatPlan{}, err
	}
	if q.ReviewOf != "" && sum([]byte(input)) != retryHash {
		return ChatPlan{}, access.ErrRestricted
	}
	token, err := a.previewChat(q)
	if err != nil {
		return ChatPlan{}, err
	}
	a.disclosure.chat.context = slices.Clone(plan.Context)
	a.disclosure.chat.inputHash = sum([]byte(input))
	q.Token = token
	plan.Request = q
	return plan, nil
}

func excluded(exclusions []access.Ref, r access.Ref) bool {
	for _, x := range exclusions {
		if x.ID == r.ID && (x.Part == "" || x.Kind == r.Kind && x.Part == r.Part) {
			return true
		}
	}
	return false
}

func (a *Agent) privateDecisions(tx *sql.Tx, q ChatRequest, o *access.Owner) ([]access.Decision, error) {
	return o.Decisions().PrivateDecisionsTx(a.s.ctx, tx, q.Version, q.Channel, q.Sources, func(r access.Ref) bool { return excluded(q.Excluded, r) })
}

func blockedReason(items []AccessItem, r access.Ref) string {
	reason := "unavailable"
	for _, item := range items {
		if item.Ref == r {
			if !item.Selectable {
				return "unsupported"
			}
			return "permission"
		}
		if item.Ref.ID == r.ID && item.Ref.Kind == r.Kind && item.Ref.Part == r.Part {
			reason = "stale"
		}
	}
	return reason
}

func (a *Agent) recallChat(q ChatRequest, candidates []access.Ref, o *access.Owner) ([]access.Ref, error) {
	query := normalized(q.Question)
	pairs := strings.Fields(store.HanPairs(query))
	return o.MatchPrivate(a.s.ctx, q.Version, q.Channel, candidates, func(r access.Ref) bool { return excluded(q.Excluded, r) }, func(body string) int {
		value := normalized(body)
		if value == "" || len(body) > 4096 {
			return 0
		}
		if strings.Contains(query, value) || strings.Contains(value, query) {
			return 10000 + len(value)
		}
		if selfName(body) != "" && asksName(query) || asksEmployment(query) && employmentStatement(body) {
			return 1000
		}
		n := 0
		for _, pair := range pairs {
			// A generic job term alone also matches unrelated vacancies.
			if asksEmployment(query) && (pair == "岗位" || pair == "部门" || pair == "任职" || pair == "职位") {
				continue
			}
			if strings.Contains(value, pair) {
				n++
			}
		}
		return n
	})
}
