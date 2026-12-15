package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"strings"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

// Local display history only. Never replay stored text as instructions,
// approval state, tool results or consent to send data to a provider.
type ChatMessage struct {
	ID         string `json:"id"`
	Sender     string `json:"sender"`
	Text       string `json:"text"`
	Task       string `json:"task,omitempty"`
	ScopeLabel string `json:"scopeLabel,omitempty"`
	StatusNote string `json:"statusNote,omitempty"`
}

type ChatHistory struct {
	SessionID string        `json:"sessionId"`
	Messages  []ChatMessage `json:"messages"`
}

// Atomic migration in the agent startup transaction, including upgrades
// from workspaces created before the desktop had local chat history.
func initChatHistory(tx *sql.Tx) error {
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS agent_chat_session(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS agent_chat_heading(board TEXT PRIMARY KEY REFERENCES canvas(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, element TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS agent_chat_board(task TEXT PRIMARY KEY REFERENCES agent_chat_receipt(task), session TEXT NOT NULL, board TEXT NOT NULL, revision INTEGER NOT NULL, line TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS agent_chat_review(
 task TEXT PRIMARY KEY REFERENCES agent_chat_receipt(task), question_hash TEXT NOT NULL,
 previous TEXT UNIQUE, outcome TEXT NOT NULL, drawing TEXT);
 CREATE TABLE IF NOT EXISTS agent_chat_retry(
 task TEXT PRIMARY KEY REFERENCES agent_chat_review(task) ON DELETE CASCADE,
 excluded TEXT NOT NULL, input_hash TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS agent_chat_message(
 seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES agent_chat_session(id),
 id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL CHECK(sender IN ('user','assistant')),
 body TEXT NOT NULL, task TEXT NOT NULL, scope_label TEXT NOT NULL, status_note TEXT NOT NULL);`); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO agent_chat_session VALUES(1,?) ON CONFLICT(singleton) DO NOTHING", rand.Text()); err != nil {
		return err
	}
	return initSessions(tx)
}

func (a *Agent) GetChatHistory() (history ChatHistory, err error) {
	if a.s.db == nil {
		return history, ErrNotFound
	}
	tx, err := a.s.db.BeginTx(a.s.ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return history, err
	}
	defer store.ReportRollback(tx, &err)
	if err = tx.QueryRow("SELECT id FROM agent_chat_session WHERE singleton=1").Scan(&history.SessionID); err != nil {
		return history, err
	}
	rows, err := tx.Query(`SELECT m.id,m.sender,m.body,m.task,m.scope_label,m.status_note,r.channel,r.sources,c.ids
 FROM agent_chat_message m
 LEFT JOIN agent_chat_receipt r ON r.task=m.task AND r.session=m.session
 LEFT JOIN agent_context c ON c.task=r.task
 WHERE m.session=? ORDER BY m.seq`, history.SessionID)
	if err != nil {
		return history, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	history.Messages = []ChatMessage{}
	readable := a.s.historyVisibility(tx, nil, nil)
	for rows.Next() {
		var channel, raw, ids sql.NullString
		var m ChatMessage
		if err = rows.Scan(&m.ID, &m.Sender, &m.Text, &m.Task, &m.ScopeLabel, &m.StatusNote, &channel, &raw, &ids); err != nil {
			return ChatHistory{}, err
		}
		visible, e := readable(m.Task, channel, raw, ids)
		if e != nil {
			return ChatHistory{}, e
		}
		if !visible {
			m.ScopeLabel = ""
			m.StatusNote = ""
			if m.Sender == "assistant" {
				m.Text = "来源已失效，无法显示这条答复。"
			}
		}
		history.Messages = append(history.Messages, m)
	}
	if err = rows.Err(); err != nil {
		return ChatHistory{}, err
	}
	return history, tx.Commit()
}

func checkChatSession(tx *sql.Tx, id string) error {
	var current string
	if err := tx.QueryRow("SELECT id FROM agent_chat_session WHERE singleton=1").Scan(&current); err != nil {
		return err
	}
	if current != id {
		return pi.ErrStaleRevision
	}
	return nil
}

func (a *Agent) AppendChatMessage(sessionID string, m ChatMessage) error {
	statusOnly := m.Sender == "assistant" && strings.TrimSpace(m.StatusNote) != ""
	if !logical(m.ID) || m.Task != "" && !logical(m.Task) || len(m.ScopeLabel) > 2048 || len(m.StatusNote) > 4096 || len(m.Text) > 65536 ||
		(m.Sender != "user" && m.Sender != "assistant") || strings.TrimSpace(m.Text) == "" && !statusOnly {
		return errors.New("invalid chat message")
	}
	return a.s.transaction(func(tx *sql.Tx) error {
		if err := checkChatSession(tx, sessionID); err != nil {
			return err
		}
		var prior ChatMessage
		var session string
		err := tx.QueryRow("SELECT session,id,sender,body,task,scope_label,status_note FROM agent_chat_message WHERE id=?", m.ID).Scan(&session, &prior.ID, &prior.Sender, &prior.Text, &prior.Task, &prior.ScopeLabel, &prior.StatusNote)
		if err == nil {
			if session != sessionID || prior != m {
				return ErrConflict
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		_, err = tx.Exec("INSERT INTO agent_chat_message(session,id,sender,body,task,scope_label,status_note) VALUES(?,?,?,?,?,?,?)", sessionID, m.ID, m.Sender, m.Text, m.Task, m.ScopeLabel, m.StatusNote)
		if err != nil || m.Sender != "user" || m.Task == "" {
			return err
		}
		return rememberCompletedTurn(tx, sessionID, m.Task)
	})
}

func (a *Agent) ClearChatHistory(sessionID string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	next := rand.Text()
	err := a.s.transaction(func(tx *sql.Tx) error {
		if err := checkChatSession(tx, sessionID); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM agent_chat_message WHERE session=?", sessionID); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM agent_chat_review WHERE task IN (SELECT task FROM agent_chat_receipt WHERE session=?)", sessionID); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM agent_sessions WHERE id=?", sessionID); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO agent_sessions(id) VALUES(?)", next); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE agent_chat_session SET id=? WHERE singleton=1", next)
		return err
	})
	if err != nil {
		return "", err
	}
	a.inputs.Lock()
	defer a.inputs.Unlock()
	for id, v := range a.inputs.items {
		if v.SessionID == sessionID {
			a.inputs.drop(id)
		}
	}
	return next, nil
}

// The history panel and local search check derived answers against the same
// live channel, fragment permissions and retained memory on this snapshot.
func (s *Service) historyVisibility(tx *sql.Tx, can func(access.Ref) bool, omit []access.Ref) func(string, sql.NullString, sql.NullString, sql.NullString) (bool, error) {
	var owner *access.Owner
	var current access.Channel
	var readable func([]access.Ref) bool
	visibility := map[string]bool{}

	return func(task string, channel, raw, ids sql.NullString) (bool, error) {
		var refs []access.Ref
		if raw.Valid && json.Unmarshal([]byte(raw.String), &refs) != nil {
			return false, ErrConflict
		}
		for _, ref := range refs {
			if can != nil && !can(ref) {
				return false, nil
			}
		}
		if len(refs) > 0 || ids.Valid {
			if owner == nil {
				opts, has, key, e := modelconfig.TargetTx(tx)
				if e != nil {
					return false, e
				}
				if has {
					current.ID = channelID(opts, key)
				}
				owner = access.New(s.db, adapters(), current)
				readable, e = owner.Decisions().HistoryReaderTx(s.ctx, tx, current.ID)
				if e != nil {
					return false, e
				}
			}
			visible, known := visibility[task]
			if !known {
				visible = channel.String != "" && channel.String == current.ID && readable(refs) && (!ids.Valid || s.checkMemoryExceptTx(tx, task, owner, omit) == nil)
				if visible {
					// A private decision is never a shared draft. A superseded
					// generation must not return via stored display history.
					var superseded bool
					if e := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_flow_run u
                JOIN agent_chat_receipt r USING(task)
                JOIN chat_task t ON t.id=u.goal
                JOIN chat_flow f ON f.session=t.session
                WHERE u.task=? AND (t.revision<>u.revision OR t.state<>'ready' OR
                EXISTS(SELECT 1 FROM chat_hold WHERE goal=t.id AND revision=t.revision) OR
                (t.audience='selected' AND NOT EXISTS(SELECT 1 FROM chat_scope s WHERE s.goal=u.goal
                AND s.run=u.task AND s.digest<>'' AND s.id=(SELECT max(id) FROM chat_scope WHERE goal=u.goal)))) )`, task).Scan(&superseded); e != nil {
						return false, e
					}
					visible = !superseded
				}
				visibility[task] = visible
			}

			return visible, nil
		}
		return true, nil
	}
}

func (a *Agent) searchAnswers(tx *sql.Tx, omit []access.Ref, can func(access.Ref) bool, add chatVisitor) (err error) {
	rows, err := tx.Query(`SELECT m.id,m.session,m.task,m.body,m.created,r.channel,r.sources,c.ids,
 (SELECT id FROM agent_chat_message u WHERE u.session=m.session AND u.task=m.task AND u.sender='user' ORDER BY u.seq LIMIT 1)
 FROM agent_chat_message m JOIN agent_chat_receipt r ON r.task=m.task AND r.session=m.session
 LEFT JOIN agent_context c ON c.task=r.task
 WHERE m.sender='assistant' AND r.state='completed' AND trim(m.body)<>'' ORDER BY m.seq`)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	readable := a.s.historyVisibility(tx, can, omit)
	for rows.Next() {
		var channel, raw, ids, parent sql.NullString
		var task, body string
		h := ChatHit{Title: "模型答复（非事实）", State: "assistant", Ref: access.Ref{Kind: "chat", Revision: 1}}
		if err := rows.Scan(&h.Ref.ID, &h.SessionID, &task, &body, &h.At, &channel, &raw, &ids, &parent); err != nil {
			return err
		}
		if excluded(omit, access.Ref{Kind: "chat", ID: parent.String}) {
			continue
		}
		ok, e := readable(task, channel, raw, ids)
		if e != nil {
			return e
		}
		if ok {
			add(h, body, false)
		}
	}
	return rows.Err()
}
