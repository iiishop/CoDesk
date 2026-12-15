package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
)

type chatPreview struct {
	draft                    draftPlan
	sharedQuestion           string
	epoch                    int64
	page                     *lookupPage
	task                     string
	context                  []ChatExcerpt
	token, digest, inputHash string
	until                    time.Time
}

func chatDigest(q ChatRequest) (string, error) {
	q.Token, q.Confirmed = "", false
	data, err := json.Marshal(q)
	return sum(data), err
}

// PreviewChat binds one explicit turn, never a whole workspace or history.
// Manual mentions are supplied as concrete permitted fragments in Sources.
func (a *Agent) PreviewChat(q ChatRequest) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	if q.sharedFlow() || q.LookupOf != "" || q.IncludeHistory || len(q.Memory)+len(q.Inputs) > 0 || len(q.Excluded) > 0 || q.ReviewOf != "" {
		return "", access.ErrRestricted
	}
	return a.previewChat(q)
}
func (q ChatRequest) processing() access.Request {
	req := access.Request{Action: access.Private, Channel: q.Channel}
	if len(q.Audience) > 0 {
		req.Action = access.Report
		req.Audience = q.Audience
	}
	return req
}
func (a *Agent) validChat(q ChatRequest) bool {
	if q.sharedFlow() != (q.AudienceTarget != nil) {
		return false
	}
	if q.LookupOf != "" && (!logical(q.LookupOf) || len(q.LookupOf) > 128) || len(q.Audience) > 128 || len(q.Audience) > 0 && len(q.Inputs) > 0 {
		return false
	}
	hasInput := required(q.Question, 4096) || q.Question == "" && len(q.Inputs) > 0
	return a.s.db != nil && safeChatURLs(q.Question) && q.Scope == "private" && !q.Confirmed && q.Token == "" && logical(q.Task) && len(q.Task) <= 128 && hasInput &&
		q.SessionID != "" && q.Version != "" && q.Channel != "" && len(q.Sources)+len(q.Inputs)+len(q.Memory) <= 32 && len(q.Chunks)+len(q.References) == 0
}
func (a *Agent) previewChat(q ChatRequest) (string, error) {
	if !a.validChat(q) {
		return "", access.ErrRestricted
	}
	o, ch, _, err := a.disclosureOwner()
	if err != nil || ch.ID != q.Channel {
		return "", access.ErrRestricted
	}
	if len(q.Sources) > 0 {
		refs, err := o.Select(a.s.ctx, q.Version, q.processing(), q.Sources)
		if err != nil || len(refs) != len(q.Sources) {
			return "", access.ErrRestricted
		}
	}
	var epoch int64
	if err = a.s.readRecall(func(r *recallRead) error {
		head, e := flowHead(r.tx, q.SessionID)
		if e != nil {
			return e
		}
		epoch = head.Epoch
		if q.FlowTask == "" {
			if q.FlowEpoch != 0 {
				return ErrConflict
			}
			q.FlowEpoch = epoch
		}
		if err := reviewRetry(r.tx, q); err != nil {
			return err
		}
		if e := checkScope(r.tx, q); e != nil {
			return e
		}
		err := a.checkTurn(r.tx, q, o)
		if q.FlowTask == "" {
			q.FlowEpoch = 0
		}
		return err
	}); err != nil {
		return "", err
	}
	digest, err := chatDigest(q)
	if err != nil {
		return "", err
	}
	token := rand.Text()
	a.disclosure.chat = chatPreview{epoch: epoch, task: q.Task, token: token, digest: digest, until: time.Now().Add(5 * time.Minute)}
	return token, nil
}

func (a *Agent) ChatStatus(task string) (string, error) {
	if a.s.db == nil || !logical(task) || len(task) > 128 {
		return "", ErrConflict
	}
	if _, active := a.chats.Load(task); active {
		return "running", nil
	}
	var state string
	err := a.s.db.QueryRowContext(a.s.ctx, "SELECT state FROM agent_chat_receipt WHERE task=?", task).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return "missing", nil
	}
	if err != nil {
		return "", err
	}
	if state == "running" {
		if _, ok := a.chats.Load(task); !ok {
			// A dispatch could have committed between the read and check.
			err = a.s.db.QueryRowContext(a.s.ctx, "SELECT CASE state WHEN 'running' THEN 'unknown' ELSE state END FROM agent_chat_receipt WHERE task=?", task).Scan(&state)
			if err != nil {
				return "", err
			}
		}
	}
	return state, nil
}
func (a *Agent) checkTurn(tx *sql.Tx, q ChatRequest, o *access.Owner) error {
	if err := checkChatSession(tx, q.SessionID); err != nil {
		return ErrConflict
	}
	if e := checkFlowTurn(tx, q); e != nil {
		return e
	}
	opts, has, key, err := modelconfig.TargetTx(tx)
	if err != nil || !has || opts.BaseURL != q.BaseURL || opts.Model != q.Model || channelID(opts, key) != q.Channel {
		return access.ErrRestricted
	}
	if q.sharedFlow() {
		m, e := o.MembersTx(a.s.ctx, tx, q.Version)
		var catalog DisclosureCatalog
		if e != nil || catalog.loadIdentities(tx, m, nil) != nil || !catalog.matchesTarget(q) {
			return access.ErrRestricted
		}
	}
	for j, id := range q.Audience {
		var one int
		if slices.Contains(q.Audience[:j], id) || tx.QueryRow("SELECT 1 FROM entity WHERE id=? AND deleted=0 AND kind='person' AND redirect_to IS NULL", id).Scan(&one) != nil {
			return access.ErrRestricted
		}
	}
	if _, err := a.chatContext(tx, q, o, false); err != nil {
		return err
	}
	if len(q.Sources) > 0 {
		names, e := nameEvidenceTx(tx)
		if e != nil {
			return e
		}
		q.Excluded = append(slices.Clone(q.Excluded), names.obsolete...)
		if q.LookupOf != "" {
			pairs, e := capturedMessages(tx, q.Channel)
			if e != nil {
				return e
			}
			q.Excluded = mirrorExclusions(q.Excluded, pairs)
			for _, pair := range pairs {
				if pair.forgotten {
					q.Excluded = append(q.Excluded, pair.source)
				}
			}
		}
	}
	decisions, err := a.privateDecisions(tx, q, o)
	for _, d := range decisions {
		if !d.Allowed {
			return access.ErrRestricted
		}
	}
	if err != nil {
		return access.ErrRestricted
	}
	return nil
}

// Approval never renews the original processing permission. A rejected
// or reverted proposal remains available locally for auditing.
func (s *Service) checkChatApproval(tx *sql.Tx, batch string) error {
	var task, channel, version, raw string
	err := tx.QueryRow("SELECT task,channel,version,sources FROM agent_chat_receipt WHERE batch=?", batch).Scan(&task, &channel, &version, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := checkFlowRun(tx, task); err != nil {
		return err
	}
	var refs []access.Ref
	opts, has, key, err := modelconfig.TargetTx(tx)
	if err != nil || !has || channelID(opts, key) != channel || json.Unmarshal([]byte(raw), &refs) != nil {
		return access.ErrRestricted
	}
	o := access.New(s.db, adapters(), access.Channel{ID: channel})
	current, err := o.Decisions().AuthorizeTx(s.ctx, tx, access.Request{Action: access.Private, Channel: channel}, refs)
	if err != nil || current != version {
		return access.ErrRestricted
	}
	return s.checkMemoryTx(tx, task, o)
}

// An expanded roster is not a selector. Bind the displayed identity as well
// as the exact recipients to the preview digest and follow-up receipts.
type ChatAudienceTarget struct {
	Selector access.Selector `json:"selector"`
	Label    string          `json:"label"`
}

func sameChatTarget(a, b *ChatAudienceTarget) bool {
	return a == b || a != nil && b != nil && *a == *b
}
func (c DisclosureCatalog) matchesTarget(q ChatRequest) bool {
	t := q.AudienceTarget
	if t == nil || len(q.Audience) == 0 {
		return false
	}
	for _, item := range c.Identities {
		if item.Selector == t.Selector && item.Label == t.Label {
			if len(item.MemberIDs) != len(q.Audience) {
				return false
			}
			for _, member := range item.MemberIDs {
				if !slices.Contains(q.Audience, member) {
					return false
				}
			}
			return true
		}
	}
	return false
}
