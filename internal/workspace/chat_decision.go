package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/pi"
)

// The personal planning call has no tools. Never serialize FlowState here:
// receipts, old answers and workspace material aren't decision inputs.
type decisionInput struct {
	Inputs []FlowInput `json:"inputs"`
	Tasks  []FlowTask  `json:"tasks"`
}

func (a *Agent) decisionCheck(tx *sql.Tx, id string, seq, epoch int64, channel, version string) (int64, error) {
	f, e := flowHead(tx, id)
	if e != nil || f.Seq != seq || f.Epoch != epoch || seq < 1 {
		return 0, ErrConflict
	}
	opts, has, key, e := modelconfig.TargetTx(tx)
	if e != nil || !has || channelID(opts, key) != channel {
		return 0, access.ErrRestricted
	}
	current, e := access.New(a.s.db, adapters()).Decisions().AuthorizeTx(a.s.ctx, tx, access.Request{Action: access.Read}, nil)
	if e != nil || current != version {
		return 0, access.ErrRestricted
	}
	var decided int64
	e = tx.QueryRow(`SELECT decided FROM chat_flow WHERE session=?1 AND channel=?2 AND NOT EXISTS(
 SELECT 1 FROM chat_input i JOIN agent_memory m ON m.message=i.message WHERE i.session=?1 AND m.channel<>?2)`, id, channel).Scan(&decided)
	if e != nil {
		return 0, access.ErrRestricted
	}
	return decided, nil
}

func (a *Agent) DecideChatInput(sessionID string, seq, epoch int64, channel, version string) (FlowState, error) {
	ctx, cancel := context.WithTimeout(a.s.ctx, 90*time.Second)
	defer cancel()
	var decided int64
	var input decisionInput
	err := a.s.transactionContext(ctx, func(tx *sql.Tx) error {
		if _, e := tx.Exec("UPDATE chat_flow SET channel=? WHERE session=? AND channel=''", channel, sessionID); e != nil {
			return e
		}
		n, e := a.decisionCheck(tx, sessionID, seq, epoch, channel, version)
		if e != nil {
			return e
		}
		decided = n
		if n == seq {
			return nil
		}
		f, e := readFlow(tx, sessionID, false)
		if e != nil {
			return e
		}
		if n < 0 || int64(len(f.Inputs)) != seq || n > seq {
			return ErrConflict
		}
		first, e := heldFirst(tx, sessionID, n+1)
		if e != nil {
			return e
		}
		input = decisionInput{f.Inputs[first-1:], f.Tasks}
		for i, x := range input.Inputs {
			input.Inputs[i], e = x.effective()
			if e != nil {
				return e
			}
		}
		return nil
	})
	if err != nil {
		return FlowState{}, err
	}
	if decided == seq {
		return a.ChatFlow(sessionID)
	}
	raw, e := json.Marshal(input)
	if e != nil || len(raw) > 60000 || a.bridge == nil {
		return FlowState{}, ErrConflict
	}
	model, e := a.config.Resolve(ctx, modelconfig.Options{}, "")
	if e != nil {
		return FlowState{}, e
	}
	b := a.bridge()
	if b == nil || !b.Alive() {
		return FlowState{}, ErrConflict
	}
	valid := func(tx *sql.Tx) error {
		n, e := a.decisionCheck(tx, sessionID, seq, epoch, channel, version)
		if e != nil {
			return e
		}
		if n != decided {
			return ErrConflict
		}
		return nil
	}
	text, e := b.Generate(ctx, rand.Text(), epoch, model, pi.Prompt{System: "codesk.flow.v1", Input: string(raw)}, func() bool {
		return ctx.Err() == nil && a.bridge() == b && a.s.readRecall(func(r *recallRead) error { return valid(r.tx) }) == nil
	})
	if e != nil {
		return FlowState{}, e
	}
	var result struct {
		WorkOnly bool `json:"workOnly,omitempty"`
		Changes  []struct {
			FlowTask
			Draft bool `json:"draft"`
		} `json:"changes"`
	}
	if decodeArgs([]byte(text), &result) != nil {
		return FlowState{}, ErrConflict
	}
	e = a.s.transactionContext(ctx, func(tx *sql.Tx) error {
		if err := valid(tx); err != nil {
			return err
		}
		if result.WorkOnly {
			if result.Changes == nil || len(result.Changes) != 0 || seq-decided != 1 {
				return ErrConflict
			}
			return acknowledgeWorkStop(tx, sessionID, seq)
		}
		changes := make([]FlowTask, len(result.Changes))
		for i, x := range result.Changes {
			changes[i] = x.FlowTask
			changes[i].draft = x.Draft
		}
		return applyDecision(tx, sessionID, seq, changes)
	})
	if e != nil {
		return FlowState{}, e
	}
	return a.ChatFlow(sessionID)
}

func applyDecision(tx *sql.Tx, id string, seq int64, changes []FlowTask) error {
	if len(changes) == 0 || len(changes) > 32 {
		return ErrConflict
	}
	var first int64
	if err := tx.QueryRow("SELECT decided+1 FROM chat_flow WHERE session=?", id).Scan(&first); err != nil {
		return err
	}
	if first > seq {
		return ErrConflict
	}
	held, err := holdDecision(tx, id, first, seq, changes)
	if err != nil {
		return err
	}
	if held {
		return finishDecision(tx, id, seq)
	}
	seen := map[string]bool{}
	for _, x := range changes {
		if seen[x.ID] || x.State != "ready" && x.State != "stopped" && x.State != "clarify" ||
			x.Audience != "private" && x.Audience != "selected" || len(x.Note) > 4096 || len(x.Question) > 4096 ||
			x.State != "stopped" && !required(x.Question, 4096) || !safeChatURLs(x.Question) || !safeChatURLs(x.Note) {
			return ErrConflict
		}
		if x.ID == "" {
			if x.Revision != 0 || x.State == "stopped" {
				return ErrConflict
			}
			x.ID = rand.Text()
			if _, e := tx.Exec("INSERT INTO chat_task VALUES(?,?,1,?,?,?,?)", id, x.ID, x.State, x.Question, x.Audience, x.Note); e != nil {
				return e
			}
		} else {
			seen[x.ID] = true
			// Record withdrawal even when no audience preview was ever opened.
			// The revision update below is in this same transaction.
			if x.Audience == "private" {
				if _, err := tx.Exec(`INSERT INTO chat_withdrawal(goal,revision)
 SELECT id,revision+1 FROM chat_task WHERE session=? AND id=? AND revision=? AND audience='selected'`, id, x.ID, x.Revision); err != nil {
					return err
				}
			}
			var rev int64
			e := tx.QueryRow(`UPDATE chat_task SET revision=revision+1,state=?,question=?,audience=?,note=?
 WHERE session=? AND id=? AND revision=? AND substr(?,1,length(note))=note
 AND (?<>'selected' OR (audience='selected' AND state<>'stopped')) RETURNING revision`, x.State, x.Question, x.Audience, x.Note, id, x.ID, x.Revision, x.Note, x.Audience).Scan(&rev)
			if e != nil {
				return ErrConflict
			}
		}
		if x.draft {
			if _, e := tx.Exec("INSERT INTO chat_draft VALUES(?,?) ON CONFLICT DO NOTHING", x.ID, x.Revision+1); e != nil {
				return e
			}
		}
		if _, e := tx.Exec("INSERT INTO chat_coverage VALUES(?,?,?,?)", x.ID, x.Revision+1, first, seq); e != nil {
			return e
		}
	}
	return finishDecision(tx, id, seq)
}

func checkFlowTurn(tx *sql.Tx, q ChatRequest) error {
	if previous := q.LookupOf + q.ReviewOf; previous != "" {
		if err := checkFlowRun(tx, previous); err != nil {
			return err
		}
		var mismatch bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM chat_flow_run WHERE task=? AND (goal<>? OR revision<>?))", previous, q.FlowTask, q.FlowRevision).Scan(&mismatch); err != nil || mismatch {
			return ErrConflict
		}
	}
	if q.FlowTask == "" {
		head, e := flowHead(tx, q.SessionID)
		if e != nil || q.FlowRevision != 0 || q.FlowEpoch != head.Epoch || (head.Seq > 0 && len(q.Audience) > 0) {
			return ErrConflict
		}
		return nil
	}
	var ok bool
	e := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_flow f JOIN chat_task t USING(session)
 WHERE session=? AND epoch=? AND paused=0 AND channel=? AND id=? AND revision=? AND state='ready'
 AND question=? AND (audience='selected')=? AND NOT EXISTS(SELECT 1 FROM chat_hold WHERE goal=t.id AND revision=t.revision) AND NOT EXISTS(
 SELECT 1 FROM chat_input i JOIN agent_memory m ON m.message=i.message WHERE i.session=f.session AND m.channel<>f.channel))`, q.SessionID, q.FlowEpoch, q.Channel, q.FlowTask, q.FlowRevision, q.Question, len(q.Audience) > 0).Scan(&ok)
	if e != nil || !ok {
		return ErrConflict
	}
	return nil
}

func checkFlowRun(tx *sql.Tx, task string) error {
	var stale bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_flow_run u JOIN agent_chat_receipt r USING(task)
 LEFT JOIN chat_flow f ON f.session=r.session WHERE u.task=? AND
 (coalesce(f.epoch,0)<>u.epoch OR NOT EXISTS(SELECT 1 FROM agent_chat_session WHERE id=r.session)))`, task).Scan(&stale)
	if err != nil {
		return err
	}
	if stale {
		return ErrConflict
	}
	return nil
}
