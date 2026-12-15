package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"

	"github.com/iiishop/CoDesk/internal/access"
)

type FlowInput struct {
	Resolution string `json:"resolution,omitempty"`
	Correction string `json:"correction,omitempty"`
	ID         string `json:"id"`
	Seq        int64  `json:"seq"`
	Text       string `json:"text"`
}
type FlowTask struct {
	draft    bool
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	State    string `json:"state"`
	Question string `json:"question"`
	Audience string `json:"audience"`
	Note     string `json:"note"`
}
type WorkReceipt struct {
	Before string `json:"before"`
	At     int64  `json:"at"`
	Ticket string `json:"ticket"`
	Target Ref    `json:"target"`
	Title  string `json:"title"`
	State  string `json:"state"`
}
type FlowState struct {
	SessionID string        `json:"sessionId"`
	Seq       int64         `json:"seq"`
	Epoch     int64         `json:"epoch"`
	Paused    bool          `json:"paused"`
	Inputs    []FlowInput   `json:"inputs"`
	Tasks     []FlowTask    `json:"tasks"`
	Receipts  []WorkReceipt `json:"receipts"`
}

func initFlow(tx *sql.Tx) error {
	_, err := tx.Exec(`CREATE TABLE IF NOT EXISTS chat_flow(
 session TEXT PRIMARY KEY REFERENCES agent_sessions(id) ON DELETE CASCADE,
 epoch INTEGER NOT NULL DEFAULT 0, decided INTEGER NOT NULL DEFAULT 0,
 paused INTEGER NOT NULL DEFAULT 0,channel TEXT NOT NULL DEFAULT '');
 CREATE TABLE IF NOT EXISTS chat_flow_run(task TEXT PRIMARY KEY REFERENCES agent_chat_receipt(task) ON DELETE CASCADE,epoch INTEGER NOT NULL,goal TEXT NOT NULL,revision INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_pause(
 session TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,id TEXT NOT NULL,PRIMARY KEY(session,id));
 CREATE TABLE IF NOT EXISTS chat_input(
 session TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,seq INTEGER NOT NULL,
 message TEXT UNIQUE REFERENCES agent_chat_message(id) ON DELETE CASCADE,PRIMARY KEY(session,seq));
 CREATE TABLE IF NOT EXISTS chat_resolution(
 message TEXT PRIMARY KEY REFERENCES chat_input(message) ON DELETE CASCADE,
 state TEXT NOT NULL CHECK(state IN ('excluded','corrected')), correction TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_task(
 session TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,id TEXT PRIMARY KEY,revision INTEGER NOT NULL,
 state TEXT NOT NULL,question TEXT NOT NULL,audience TEXT NOT NULL,note TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_work(
 session TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,ticket TEXT PRIMARY KEY,
 epoch INTEGER NOT NULL,target TEXT NOT NULL,revision INTEGER NOT NULL,title TEXT NOT NULL,
 policy TEXT NOT NULL,state TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_hold(
 goal TEXT REFERENCES chat_task(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
 first_seq INTEGER NOT NULL,last_seq INTEGER NOT NULL,question TEXT NOT NULL,PRIMARY KEY(goal,revision,first_seq));
 CREATE TABLE IF NOT EXISTS chat_work_stop(
 session TEXT PRIMARY KEY REFERENCES chat_flow(session) ON DELETE CASCADE,
 ticket TEXT UNIQUE REFERENCES chat_work(ticket) ON DELETE CASCADE, seq INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS chat_work_session ON chat_work(session,state);`)
	if err != nil {
		return err
	}
	var migrated bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('chat_work') WHERE name='prior')").Scan(&migrated); err != nil || migrated {
		return err
	}
	_, err = tx.Exec(`ALTER TABLE chat_work ADD COLUMN prior TEXT NOT NULL DEFAULT '';
 ALTER TABLE chat_work ADD COLUMN stamp INTEGER NOT NULL DEFAULT 0;`)
	return err
}

func flowHead(tx *sql.Tx, id string) (f FlowState, err error) {
	if err = checkChatSession(tx, id); err != nil {
		return
	}
	f.SessionID = id
	err = tx.QueryRow(`SELECT coalesce((SELECT max(seq) FROM chat_input WHERE session=?1),0),
 coalesce(epoch,0),coalesce(paused,0) FROM agent_chat_session LEFT JOIN chat_flow ON session=id WHERE id=?1`, id).Scan(&f.Seq, &f.Epoch, &f.Paused)
	return
}

func readFlow(tx *sql.Tx, id string, display bool) (FlowState, error) {
	f, err := flowHead(tx, id)
	if err != nil {
		return FlowState{}, err
	}
	rows, err := tx.Query(`SELECT `+flowInputFields+` FROM chat_input i`+flowInputJoin+`WHERE i.session=? ORDER BY i.seq`, id)
	if err != nil {
		return FlowState{}, err
	}
	f.Inputs, err = collect(rows, scanFlowInput)
	if err != nil {
		return FlowState{}, err
	}
	query := `SELECT id,revision,state,question,audience,note FROM chat_task WHERE session=? ORDER BY rowid`
	if display {
		query = `SELECT t.id,t.revision,CASE WHEN h.goal IS NULL THEN t.state ELSE 'clarify' END,
 coalesce(h.question,t.question),t.audience,t.note FROM chat_task t
 LEFT JOIN chat_hold h ON h.goal=t.id AND h.revision=t.revision
 AND h.first_seq=(SELECT max(first_seq) FROM chat_hold WHERE goal=t.id AND revision=t.revision)
 WHERE t.session=? ORDER BY t.rowid`
	}
	rows, err = tx.Query(query, id)
	if err != nil {
		return FlowState{}, err
	}
	f.Tasks, err = collect(rows, func(r *sql.Rows) (x FlowTask, e error) {
		e = r.Scan(&x.ID, &x.Revision, &x.State, &x.Question, &x.Audience, &x.Note)
		return
	})
	if err != nil {
		return FlowState{}, err
	}
	rows, err = tx.Query("SELECT "+receiptFields+" FROM chat_work WHERE session=? ORDER BY rowid", id)
	if err != nil {
		return FlowState{}, err
	}
	f.Receipts, err = collect(rows, func(r *sql.Rows) (WorkReceipt, error) { return scanWork(r) })
	return f, err
}
func (a *Agent) ChatFlow(sessionID string) (out FlowState, err error) {
	err = a.s.readRecall(func(r *recallRead) error {
		var e error
		out, e = readFlow(r.tx, sessionID, true)
		return e
	})
	return
}

// A pause never takes the model mutex. The SQLite write is the ordering
// point shared with acceptance, including while the sidecar is blocked.
func fenceFlow(tx *sql.Tx, id string) error {
	if _, e := tx.Exec(`INSERT INTO chat_flow(session,epoch,paused) VALUES(?,1,1)
 ON CONFLICT(session) DO UPDATE SET epoch=epoch+1,paused=1`, id); e != nil {
		return e
	}
	if _, e := tx.Exec(`INSERT INTO chat_work_stop(session,ticket,seq)
 SELECT w.session,w.ticket,f.decided+1 FROM chat_work w JOIN chat_flow f USING(session)
 WHERE w.session=? AND state='pending' AND expires>unixepoch()
 GROUP BY w.session HAVING count(*)=1 ON CONFLICT(session) DO NOTHING`, id); e != nil {
		return e
	}
	_, e := tx.Exec("UPDATE chat_work SET state='stopped',stamp=unixepoch() WHERE session=? AND state='pending'", id)
	return e
}
func (a *Agent) PauseChat(sessionID, id string) (FlowState, error) {
	if !logical(id) {
		return FlowState{}, ErrConflict
	}
	err := a.s.transaction(func(tx *sql.Tx) error {
		if e := checkChatSession(tx, sessionID); e != nil {
			return e
		}
		r, e := tx.Exec("INSERT INTO chat_pause VALUES(?,?) ON CONFLICT DO NOTHING", sessionID, id)
		if e != nil {
			return e
		}
		n, e := r.RowsAffected()
		if e != nil || n == 0 {
			return e
		}
		return fenceFlow(tx, sessionID)
	})
	if err != nil {
		return FlowState{}, err
	}
	return a.ChatFlow(sessionID)
}
func (a *Agent) SubmitChatInput(sessionID, id string, seq int64, text string) (FlowState, error) {
	if !required(text, 4096) {
		return FlowState{}, errInvalidInput
	}
	if !logical(id) || seq < 1 {
		return FlowState{}, ErrConflict
	}
	err := a.s.transaction(func(tx *sql.Tx) error {
		f, e := flowHead(tx, sessionID)
		if e != nil {
			return e
		}
		if seq <= f.Seq {
			var match bool
			if e = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_input i JOIN agent_chat_message m ON m.id=i.message WHERE i.session=? AND i.seq=? AND m.id=? AND m.body=?)`, sessionID, seq, id, text).Scan(&match); e != nil {
				return e
			}
			if !match {
				return ErrConflict
			}
			return nil
		}
		if seq != f.Seq+1 {
			return ErrConflict
		}
		if _, e = tx.Exec(`INSERT INTO agent_chat_message(session,id,sender,body,task,scope_label,status_note) VALUES(?,?,'user',?,'','','')`, sessionID, id, text); e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO chat_input VALUES(?,?,?)", sessionID, seq, id); e != nil {
			return e
		}
		return fenceFlow(tx, sessionID)
	})
	if err != nil {
		return FlowState{}, err
	}
	return a.ChatFlow(sessionID)
}

const receiptFields = `ticket,target,revision,title,prior,stamp,CASE WHEN state='pending' AND expires<=unixepoch() THEN 'stopped' ELSE state END`

func scanWork(row scanner) (r WorkReceipt, err error) {
	r.Target.Kind = "work_item"
	err = row.Scan(&r.Ticket, &r.Target.ID, &r.Target.Revision, &r.Title, &r.Before, &r.At, &r.State)
	return
}
func (a *Agent) workPolicy(tx *sql.Tx, target Ref) (string, error) {
	if target.Kind != "work_item" || a.completeWork == nil {
		return "", ErrConflict
	}
	return access.New(a.s.db, adapters()).Decisions().AuthorizeTx(a.s.ctx, tx, access.Request{Action: access.Write}, []access.Ref{{Kind: target.Kind, ID: target.ID, Revision: target.Revision}})
}
func (a *Agent) PreviewChatWork(sessionID string, epoch int64, target Ref) (out WorkReceipt, err error) {
	err = a.s.transaction(func(tx *sql.Tx) error {
		f, e := flowHead(tx, sessionID)
		if e != nil {
			return e
		}
		if f.Paused || f.Epoch != epoch {
			return ErrConflict
		}
		policy, e := a.workPolicy(tx, target)
		if e != nil {
			return e
		}
		// A lost preview response is reconciled by ticket, never by title.
		existing, err := scanWork(tx.QueryRow("SELECT "+receiptFields+" FROM chat_work WHERE session=? AND state='pending' AND expires>unixepoch()", sessionID))
		if err == nil {
			if existing.Target != target {
				return ErrConflict
			}
			var same bool
			if e = tx.QueryRow("SELECT epoch=? AND policy=? FROM chat_work WHERE ticket=?", epoch, policy, existing.Ticket).Scan(&same); e != nil || !same {
				return ErrConflict
			}
			out = existing
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		out, e = scanWork(tx.QueryRow(`INSERT INTO chat_work SELECT ?,?,?,id,revision,title,?,'pending',unixepoch()+300,status,unixepoch() FROM work_item WHERE id=? AND revision=? AND deleted=0 AND status NOT IN ('done','cancelled') RETURNING `+receiptFields, sessionID, rand.Text(), epoch, policy, target.ID, target.Revision))
		if errors.Is(e, sql.ErrNoRows) {
			return ErrConflict
		}
		return e
	})
	return
}
func (a *Agent) ConfirmChatWork(sessionID, ticket string, confirmed bool) (out WorkReceipt, err error) {
	err = a.s.transaction(func(tx *sql.Tx) error {
		f, e := flowHead(tx, sessionID)
		if e != nil {
			return e
		}
		out, e = scanWork(tx.QueryRow("SELECT "+receiptFields+" FROM chat_work WHERE session=? AND ticket=?", sessionID, ticket))
		if e != nil || out.State != "pending" {
			return e
		}
		state := "stopped"
		if confirmed {
			policy, e := a.workPolicy(tx, out.Target)
			if e != nil {
				return e
			}
			var valid bool
			if e = tx.QueryRow("SELECT epoch=? AND policy=? FROM chat_work WHERE ticket=?", f.Epoch, policy, ticket).Scan(&valid); e != nil {
				return e
			}
			if !valid || f.Paused {
				return ErrConflict
			}
			if e = a.completeWork(tx, out.Target); e != nil {
				return e
			}
			state = "accepted"
		}
		return tx.QueryRow("UPDATE chat_work SET state=?,stamp=unixepoch() WHERE ticket=? RETURNING state,stamp", state, ticket).Scan(&out.State, &out.At)
	})
	if err != nil {
		return WorkReceipt{}, err
	}
	return
}

// Discarding an edit allows a fresh preview only after all submitted
// utterances are resolved. Neither old tickets nor old runs are renewed.
func (a *Agent) ResumeChat(sessionID string, epoch int64) (FlowState, error) {
	err := a.s.transaction(func(tx *sql.Tx) error {
		f, e := flowHead(tx, sessionID)
		if e != nil {
			return e
		}
		if f.Epoch != epoch {
			return ErrConflict
		}
		if f.Paused {
			if _, e = tx.Exec("DELETE FROM chat_work_stop WHERE session=? AND seq>?", sessionID, f.Seq); e != nil {
				return e
			}
		}
		_, e = tx.Exec("UPDATE chat_flow SET paused=0,epoch=epoch+1 WHERE session=? AND paused=1 AND decided=?", sessionID, f.Seq)
		return e
	})
	if err != nil {
		return FlowState{}, err
	}
	return a.ChatFlow(sessionID)
}
