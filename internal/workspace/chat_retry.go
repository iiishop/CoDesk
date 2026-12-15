package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/iiishop/CoDesk/internal/access"
)

type reviewEvidence struct {
	chatSelection
	sources, excluded []access.Ref
	inputHash         string
}

// The original receipt is authoritative. An older receipt without a frozen
// exclusion list cannot attest a safe retry, even with an empty selection.
func loadReview(tx *sql.Tx, q ChatRequest) (reviewEvidence, error) {
	var frozen reviewEvidence
	var sources, omitted, ids string
	err := tx.QueryRow(`SELECT r.sources,t.excluded,t.input_hash,coalesce((SELECT ids FROM agent_context WHERE task=r.task),'{}')
 FROM agent_chat_review v JOIN agent_chat_receipt r ON r.task=v.task
 JOIN agent_chat_retry t ON t.task=r.task
 WHERE r.task=? AND r.session=? AND v.question_hash=? AND r.state='completed' AND r.batch IS NULL
 AND v.outcome='retry' AND NOT EXISTS(SELECT 1 FROM agent_chat_review x WHERE x.previous=r.task AND x.task<>?)
 AND NOT EXISTS(SELECT 1 FROM proposal_batch b WHERE b.task=r.task)`,
		q.ReviewOf, q.SessionID, sum([]byte(q.Question)), q.Task).Scan(&sources, &omitted, &frozen.inputHash, &ids)
	if errors.Is(err, sql.ErrNoRows) {
		return frozen, ErrConflict
	}
	if err != nil {
		return frozen, err
	}
	if json.Unmarshal([]byte(ids), &frozen.chatSelection) != nil || !sameChatTarget(q.AudienceTarget, frozen.AudienceTarget) || !slices.Equal(q.Audience, frozen.Audience) || len(q.Inputs) > 0 && !slices.Equal(q.Inputs, frozen.Inputs) || json.Unmarshal([]byte(sources), &frozen.sources) != nil || json.Unmarshal([]byte(omitted), &frozen.excluded) != nil ||
		len(q.Sources) > 0 && !slices.Equal(q.Sources, frozen.sources) || len(q.Excluded) > 0 && !slices.Equal(q.Excluded, frozen.excluded) {
		return frozen, ErrConflict
	}
	return frozen, nil
}

func reviewRetry(tx *sql.Tx, q ChatRequest) error {
	if q.ReviewOf == "" {
		return nil
	}
	frozen, err := loadReview(tx, q)
	if err != nil {
		return err
	}
	if !slices.Equal(q.Memory, frozen.Memory) || !slices.Equal(q.Inputs, frozen.Inputs) || !q.ManualOnly || !slices.Equal(q.Sources, frozen.sources) || !slices.Equal(q.Excluded, frozen.excluded) {
		return ErrConflict
	}
	return nil
}

type ReviewReceipt struct {
	State    string `json:"state"`
	NextTask string `json:"nextTask,omitempty"`
}

// ChatReviewStatus lets the original bubble recover its one successor after
// a lost response. It never releases prompts, answers or source contents.
func (a *Agent) ChatReviewStatus(task string) (ReviewReceipt, error) {
	state, e := a.ChatStatus(task)
	if e != nil || state != "completed" {
		return ReviewReceipt{State: state}, e
	}
	var out ReviewReceipt
	e = a.s.db.QueryRowContext(a.s.ctx, `SELECT
 CASE WHEN x.task IS NOT NULL THEN 'continued'
 WHEN v.outcome='retry' AND (t.task IS NULL OR r.batch IS NOT NULL OR EXISTS(SELECT 1 FROM proposal_batch b WHERE b.task=r.task)) THEN 'unavailable'
 ELSE v.outcome END,coalesce(x.task,'')
 FROM agent_chat_receipt r JOIN agent_chat_session s ON r.session=s.id
 JOIN agent_chat_review v ON v.task=r.task LEFT JOIN agent_chat_retry t ON t.task=r.task
 LEFT JOIN agent_chat_review x ON x.previous=r.task WHERE r.task=? AND r.state='completed'`, task).Scan(&out.State, &out.NextTask)
	if errors.Is(e, sql.ErrNoRows) {
		return ReviewReceipt{State: "unavailable"}, nil
	}
	return out, e
}
