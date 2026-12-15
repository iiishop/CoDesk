package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"slices"
	"strings"
)

// Blocked contains zero-based positions, never labels or data for rejected refs.
// A plan with blocked sources has neither a token nor any model payload.
type ChatPlan struct {
	Clarification string `json:"clarification,omitempty"`
	page          lookupPage
	Context       []ChatExcerpt `json:"context,omitempty"`
	Request       ChatRequest   `json:"request"`
	Parts         []string      `json:"parts"`
	Reasons       []string      `json:"reasons"`
	Blocked       []int         `json:"blocked"`
	Incomplete    bool          `json:"incomplete"`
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

// Use the longest RFC3339 timestamp so local offset changes never shift a page.
// Files use Generate, which has no tool envelope.
func lookupInput(q ChatRequest, scope string, parts []string, context []ChatExcerpt) (string, error) {
	input, err := chatInput(q.Question, parts, context)
	if err != nil || len(q.Inputs) > 0 || !paged(scope) {
		return input, err
	}
	// Reserve the full policy for a possible review retry of the
	// frozen evidence, even on turns with a shorter answer policy.
	prompt := privatePrompt(q, scope, "2006-01-02T15:04:05+00:00", input, true)
	prompt.System += lookupPage{Next: 100000, Single: "organization"}.instruction()
	if !pi.FitsLookup(prompt) {
		return "", errors.New(evidenceBudgetPrefix + "tool request exceeds limit")
	}
	return input, err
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
	if err != nil || cat.Draft.Version != q.Version || q.sharedFlow() && !cat.matchesTarget(q) {
		return plan, access.ErrRestricted
	}
	var decisions []access.Decision
	var retryHash string
	var pairs []capturedMessage
	var originalExclusions []access.Ref
	var requested modelLookup
	var drafting bool
	var draft draftPlan
	var nameSource access.Ref
	err = a.s.readRecall(func(r *recallRead) error {
		var checkErr error
		drafting, checkErr = isDraft(r.tx, q)
		if checkErr != nil {
			return checkErr
		}
		if drafting {
			if err := checkFlowTurn(r.tx, q); err != nil {
				return err
			}
			if q.ManualOnly && q.LookupOf != "" {
				return access.ErrRestricted
			}
		}
		if q.LookupOf != "" {
			var e error
			requested, e = lookupRequest(r.tx, &q, true)
			if e != nil {
				return e
			}
		}
		if q.ReviewOf != "" {
			frozen, e := loadReview(r.tx, q)
			if e != nil {
				return e
			}
			q.Sources, q.Excluded, q.ManualOnly = frozen.sources, frozen.excluded, true
			q.Memory, q.Inputs = frozen.Memory, frozen.Inputs
			retryHash = frozen.inputHash
			requested = frozen.Used
			if frozen.Page != nil {
				plan.page = *frozen.Page
			}
		}
		originalExclusions = q.Excluded
		var e error
		if !requested.quotation() || len(q.Excluded)+len(q.Sources) > 0 {
			pairs, e = capturedMessages(r.tx, q.Channel)
			if e != nil {
				return e
			}
			q.Excluded = mirrorExclusions(q.Excluded, pairs)
		}
		if requested.quotation() && len(q.Sources) == 0 {
			return nil
		}
		names, e := nameEvidenceTx(r.tx)
		if e != nil {
			return e
		}
		q.Excluded = append(q.Excluded, names.obsolete...)
		if !q.ManualOnly && (requested.Scope == "profile" || requested.Scope == "currentName") && len(q.Audience) == 0 && q.IncludeHistory {
			for _, pair := range pairs {
				if pair.forgotten || excluded(q.Excluded, pair.source) || slices.Contains(q.Sources, pair.source) {
					continue
				}
				for _, r := range names.originals {
					if pair.source == r {
						nameSource = r
					}
				}
			}
		}
		decisions, e = a.privateDecisions(r.tx, q, o)
		return e
	})
	if err != nil {
		return plan, err
	}
	req := q.processing()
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
	if nameSource.ID != "" && manual+len(q.Inputs) < 32 {
		// The confirmed capture is an independently granted, revisioned source.
		// Prefer it over an obsolete manual mention on the original chat turn.
		if selected, e := o.Select(a.s.ctx, q.Version, req, []access.Ref{nameSource}); e == nil && len(selected) == 1 {
			q.Sources = append(slices.Clone(q.Sources), nameSource)
		}
	}
	if !q.ManualOnly && (requested.Scope == "workspace" || requested.Scope == "project") {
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
		var more []access.Ref
		var e error
		if requested.Scope == "project" {
			more, plan.page, e = a.projectRecall(q, requested, candidates, cat.Draft.Bindings, o, ch)
		} else {
			search := q
			if drafting {
				search.Question = requested.Query
			}
			more, plan.page, e = a.workspaceFacts(search, requested, candidates, o, ch)
			if errors.Is(e, errWorkChoice) && !drafting {
				return ChatPlan{Clarification: "找到多条同名事项，请手选要查询的事项资料。"}, nil
			}
			if drafting {
				state := "retrieved"
				if e != nil {
					state = "failed"
				}
				if err := a.draftLookupState(q, state, len(more), 0); err != nil {
					return ChatPlan{}, err
				}
			}
		}
		if e != nil {
			return ChatPlan{}, e
		}
		q.Sources = append(slices.Clone(q.Sources), more...)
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
		plan.Context, e = a.chatContext(r.tx, contextQuery, o, q.IncludeHistory && !q.ManualOnly && !drafting)
		return e
	})
	if err != nil {
		return ChatPlan{}, err
	}
	q.Excluded = originalExclusions
	original := plan.Parts
	sharedQuestion := ""
	if drafting {
		if len(plan.Context) > 0 {
			return ChatPlan{}, access.ErrRestricted
		}
		// Other edits, cancellation and model changes must not wait on the classifier.
		all := q.Sources
		a.mu.Unlock()
		sharedQuestion, q.Sources, plan.Parts, err = a.classifyScope(q, original, o, &draft)
		a.mu.Lock()
		if draft.clarification != "" && err == nil {
			return ChatPlan{Clarification: draft.clarification}, nil
		}
		if err != nil {
			return ChatPlan{}, err
		}
		if q.LookupOf != "" {
			added := all[manual:]
			count := 0
			for _, ref := range added {
				if slices.ContainsFunc(draft.keys, func(key flowFragmentKey) bool { return key.Source == ref }) {
					count++
				}
			}
			state := draft.lookupResult(len(added), count, plan.page.incomplete())
			if err := a.draftLookupState(q, state, len(added), count); err != nil {
				return ChatPlan{}, err
			}
		}
		// Counts and derived labels refer to the unfiltered page.
		plan.page = lookupPage{Next: plan.page.Next, Gap: plan.page.Gap}
	} else {
		plan.Parts, err = a.s.factParts(requested.Scope, q.Sources, original)
	}
	if err != nil {
		return ChatPlan{}, err
	}
	if !q.ManualOnly && (requested.Scope == "history" || requested.History != "") {
		var history lookupPage
		plan.Context, history, err = historyPage(q, requested, plan.Parts, plan.Context)
		if err != nil {
			return ChatPlan{}, err
		}
		if requested.Scope == "history" {
			plan.page = history
		} else {
			// A supplemental history term has no independent cursor. If it
			// overflows, the model must request that term with scope history.
			plan.page.Gap = plan.page.Gap || history.incomplete()
		}
	}
	plan.Incomplete = plan.page.incomplete()
	payload := q
	if drafting {
		payload.Question = sharedQuestion
	}
	input, err := lookupInput(payload, requested.Scope, plan.Parts, plan.Context)
	if err != nil && drafting {
		return ChatPlan{}, err
	}
	for err != nil && !paged(requested.Scope) && !q.ManualOnly && len(plan.Context) > len(q.Inputs) {
		plan.Context = plan.Context[:len(plan.Context)-1]
		plan.Incomplete = true
		input, err = lookupInput(q, requested.Scope, plan.Parts, plan.Context)
	}
	if !q.ManualOnly {
		for _, v := range plan.Context[len(q.Inputs):] {
			q.Memory = append(q.Memory, v.ID)
		}
	}
	// A paged source must never be discarded after its offset was consumed.
	for err != nil && len(q.Sources) > manual && !paged(requested.Scope) {
		q.Sources = q.Sources[:len(q.Sources)-1]
		plan.Parts, err = a.s.factParts(requested.Scope, q.Sources, original[:len(q.Sources)])
		if err != nil {
			return ChatPlan{}, err
		}
		plan.Incomplete = true
		input, err = lookupInput(q, requested.Scope, plan.Parts, plan.Context)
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
	if paged(requested.Scope) {
		page := plan.page
		a.disclosure.chat.page = &page
	}
	a.disclosure.chat.draft = draft
	a.disclosure.chat.sharedQuestion = sharedQuestion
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
	return o.Decisions().ChatDecisionsTx(a.s.ctx, tx, q.Version, q.processing(), q.Sources, func(r access.Ref) bool { return excluded(q.Excluded, r) })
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

func (a *Agent) recallChat(q ChatRequest, term string, candidates []access.Ref, o *access.Owner) ([]access.Ref, error) {
	match := newFactText(term)
	return o.MatchChat(a.s.ctx, q.Version, q.processing(), candidates, func(r access.Ref) bool { return excluded(q.Excluded, r) }, match.rank)
}
