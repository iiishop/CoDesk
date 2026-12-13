package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
)

type chatPreview struct {
	token, digest string
	until         time.Time
}

func chatDigest(q ChatRequest) string {
	q.Token, q.Confirmed = "", false
	data, _ := json.Marshal(q)
	return sum(data)
}

// PreviewChat binds one explicit turn, never a whole workspace or history.
// Manual mentions are supplied as concrete permitted fragments in Sources.
func (a *Agent) PreviewChat(q ChatRequest) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	if q.Scope != "private" || q.Confirmed || q.Token != "" || !logical(q.Task) || len(q.Task) > 128 || !required(q.Question, 4096) || q.SessionID == "" || q.Version == "" || q.Channel == "" || len(q.Sources) > 32 || len(q.Chunks)+len(q.References) != 0 {
		return "", access.ErrRestricted
	}
	o, ch, _, err := a.disclosureOwner()
	if err != nil || ch.ID != q.Channel {
		return "", access.ErrRestricted
	}
	if len(q.Sources) > 0 {
		refs, err := o.Select(a.s.ctx, q.Version, access.Request{Action: access.Private, Channel: q.Channel}, q.Sources)
		if err != nil || len(refs) != len(q.Sources) {
			return "", access.ErrRestricted
		}
	}
	if err = a.s.readRecall(func(r *recallRead) error { return a.checkTurn(r.tx, q, o) }); err != nil {
		return "", err
	}
	token := rand.Text()
	a.disclosure.chat = chatPreview{token, chatDigest(q), time.Now().Add(5 * time.Minute)}
	return token, nil
}

func (a *Agent) ChatStatus(task string) (string, error) {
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
			return "unknown", nil
		}
	}
	return state, nil
}
func (a *Agent) checkTurn(tx *sql.Tx, q ChatRequest, o *access.Owner) error {
	if err := checkChatSession(tx, q.SessionID); err != nil {
		return ErrConflict
	}
	opts, has, key, err := modelconfig.TargetTx(tx)
	if err != nil || !has || opts.BaseURL != q.BaseURL || opts.Model != q.Model || channelID(opts, key) != q.Channel {
		return access.ErrRestricted
	}
	version, err := o.Decisions().AuthorizeTx(a.s.ctx, tx, access.Request{Action: access.Private, Channel: q.Channel}, q.Sources)
	if err != nil || version != q.Version {
		return access.ErrRestricted
	}
	return nil
}
