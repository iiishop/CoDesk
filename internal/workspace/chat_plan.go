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
	Request    ChatRequest `json:"request"`
	Parts      []string    `json:"parts"`
	Reasons    []string    `json:"reasons"`
	Blocked    []int       `json:"blocked"`
	Incomplete bool        `json:"incomplete"`
}

func chatInput(question string, parts []string) (string, error) {
	raw, e := json.Marshal(struct {
		Question string   `json:"question"`
		Sources  []string `json:"sources,omitempty"`
	}{question, parts})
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
	if !a.validChat(q) || len(q.Excluded) > 128 {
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
	req := access.Request{Action: access.Private, Channel: ch.ID}
	for j, r := range q.Sources {
		_, e := o.Select(a.s.ctx, q.Version, req, []access.Ref{r})
		if e != nil || slices.Contains(q.Sources[:j], r) || excluded(q.Excluded, r) {
			reason := blockedReason(cat.Items, r)
			if slices.Contains(q.Sources[:j], r) {
				reason = "duplicate"
			} else if excluded(q.Excluded, r) {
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
	if !q.ManualOnly {
		more, e := a.recallChat(q, cat, o)
		if e != nil {
			return ChatPlan{}, e
		}
		take := min(len(more), 32-manual, 8)
		plan.Incomplete = take < len(more)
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
	input, err := chatInput(q.Question, plan.Parts)
	for err != nil && len(q.Sources) > manual {
		q.Sources = q.Sources[:len(q.Sources)-1]
		plan.Parts = plan.Parts[:len(q.Sources)]
		plan.Incomplete = true
		input, err = chatInput(q.Question, plan.Parts)
	}
	if err != nil {
		return ChatPlan{}, err
	}
	token, err := a.previewChat(q)
	if err != nil {
		return ChatPlan{}, err
	}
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

func reviewRetry(tx *sql.Tx, q ChatRequest) error {
	if q.ReviewOf == "" {
		return nil
	}
	var ok bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM agent_chat_review v JOIN agent_chat_receipt r ON r.task=v.task
 WHERE r.task=? AND r.session=? AND v.question_hash=? AND r.state='completed' AND r.batch IS NULL
 AND v.outcome='retry' AND NOT EXISTS(SELECT 1 FROM agent_chat_review x WHERE x.previous=r.task))`, q.ReviewOf, q.SessionID, sum([]byte(q.Question))).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrConflict
	}
	return nil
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

func (a *Agent) recallChat(q ChatRequest, cat DisclosureCatalog, o *access.Owner) ([]access.Ref, error) {
	var candidates []access.Ref
	for _, item := range cat.Items {
		if item.Selectable && !slices.Contains(q.Sources, item.Ref) {
			candidates = append(candidates, item.Ref)
		}
	}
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
		n := 0
		for _, pair := range pairs {
			if strings.Contains(value, pair) {
				n++
			}
		}
		return n
	})
}
