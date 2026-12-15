package workspace

import (
	"database/sql"
	"errors"

	"github.com/iiishop/CoDesk/internal/access"
)

var errInvalidInput = errors.New("chat_input_invalid")

// Original text is local history. Both planning and scope review must derive
// their effective text from the same immutable resolution in the current tx.
const flowInputFields = "m.id,i.seq,m.body,coalesce(r.state,''),coalesce(r.correction,'')"
const flowInputJoin = " JOIN agent_chat_message m ON m.id=i.message AND m.session=i.session LEFT JOIN chat_resolution r ON r.message=i.message "

func scanFlowInput(row *sql.Rows) (x FlowInput, err error) {
	err = row.Scan(&x.ID, &x.Seq, &x.Text, &x.Resolution, &x.Correction)
	if x.Resolution == "" && !safeChatURLs(x.Text) {
		x.Resolution = "restricted"
	}
	return
}

func (x FlowInput) effective() (FlowInput, error) {
	text := x.Text
	switch x.Resolution {
	case "":
	case "excluded", "corrected":
		text = chatURL.ReplaceAllStringFunc(text, func(link string) string {
			if safeChatURLs(link) {
				return link
			}
			return "[略]"
		})
		if x.Resolution == "corrected" {
			text += "\n纠正：" + x.Correction
		}
	default:
		return FlowInput{}, access.ErrRestricted
	}
	if !required(text, 4096) || !safeChatURLs(text) {
		return FlowInput{}, access.ErrRestricted
	}
	return FlowInput{ID: x.ID, Seq: x.Seq, Text: text}, nil
}

// ResolveChatInput never deletes the surrounding instruction or changes the
// sequence. An uncertain response can be reconciled by reading ChatFlow.
func (a *Agent) ResolveChatInput(sessionID, id string, seq, epoch int64, action, correction string) (FlowState, error) {
	state := "excluded"
	switch action {
	case "exclude":
		if correction != "" {
			return FlowState{}, errInvalidInput
		}
	case "correct":
		if !required(correction, 4096) || !safeChatURLs(correction) {
			return FlowState{}, errInvalidInput
		}
		state = "corrected"
	default:
		return FlowState{}, ErrConflict
	}
	err := a.s.transaction(func(tx *sql.Tx) error {
		f, e := flowHead(tx, sessionID)
		if e != nil || f.Epoch != epoch || !f.Paused {
			return ErrConflict
		}
		x := FlowInput{ID: id, Seq: seq, Resolution: state, Correction: correction}
		e = tx.QueryRow(`SELECT m.body FROM chat_input i JOIN agent_chat_message m ON i.message=m.id AND i.session=m.session
 JOIN chat_flow f ON f.session=i.session WHERE i.session=? AND i.seq=? AND m.id=? AND i.seq>f.decided
 AND NOT EXISTS(SELECT 1 FROM chat_resolution WHERE message=m.id)`, sessionID, seq, id).Scan(&x.Text)
		if e != nil || safeChatURLs(x.Text) {
			return ErrConflict
		}
		if _, e = x.effective(); e != nil {
			return errInvalidInput
		}
		if _, e = tx.Exec("INSERT INTO chat_resolution(message,state,correction) VALUES(?,?,?)", id, state, correction); e != nil {
			return e
		}
		return fenceFlow(tx, sessionID)
	})
	if err != nil {
		return FlowState{}, err
	}
	return a.ChatFlow(sessionID)
}
