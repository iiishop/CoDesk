package workspace

import (
	"crypto/rand"
	"database/sql"

	"github.com/iiishop/CoDesk/internal/access"
)

// Keep the singleton as the active pointer for existing receipt and drawing checks.
// Move its message FK to a persistent session registry once, in the startup transaction.
func initSessions(tx *sql.Tx) error {
	var migrate bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('agent_chat_message') WHERE "table"='agent_chat_session')`).Scan(&migrate); err != nil {
		return err
	}
	if migrate {
		if _, err := tx.Exec(`CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,created INTEGER NOT NULL DEFAULT(unixepoch()));
 INSERT INTO agent_sessions(id) SELECT id FROM agent_chat_session;
 ALTER TABLE agent_chat_message RENAME TO agent_old_message;
 CREATE TABLE agent_chat_message(
 seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES agent_sessions(id),
 id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL CHECK(sender IN ('user','assistant')),
 body TEXT NOT NULL, task TEXT NOT NULL, scope_label TEXT NOT NULL, status_note TEXT NOT NULL,
 created INTEGER NOT NULL DEFAULT(unixepoch()));
 INSERT INTO agent_chat_message SELECT *,0 FROM agent_old_message;
 DROP TABLE agent_old_message;
 CREATE INDEX chat_by_session ON agent_chat_message(session,seq);`); err != nil {
			return err
		}
	}
	_, err := tx.Exec(`CREATE INDEX IF NOT EXISTS chat_by_task ON agent_chat_message(task,session,sender,seq);
 CREATE TABLE IF NOT EXISTS agent_memory(message TEXT PRIMARY KEY REFERENCES agent_chat_message(id) ON DELETE CASCADE,channel TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS agent_context(task TEXT PRIMARY KEY REFERENCES agent_chat_review(task) ON DELETE CASCADE,ids TEXT NOT NULL);`)
	return err
}

type ChatSession struct {
	ID      string `json:"id"`
	Created int64  `json:"created"`
	Active  bool   `json:"active"`
}

func (a *Agent) ChatSessions() ([]ChatSession, error) {
	if a.s.db == nil {
		return nil, ErrNotFound
	}
	rows, err := a.s.db.QueryContext(a.s.ctx, `SELECT s.id,s.created,s.id=c.id FROM agent_sessions s CROSS JOIN agent_chat_session c ORDER BY s.created DESC,s.rowid DESC`)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(r *sql.Rows) (v ChatSession, e error) { e = r.Scan(&v.ID, &v.Created, &v.Active); return })
}

// Empty target creates an independent session. The expected current ID prevents
// an out-of-date window from changing which history subsequent writes address.
func (a *Agent) SwitchChatSession(current, target string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	err := a.s.transaction(func(tx *sql.Tx) error {
		if err := checkChatSession(tx, current); err != nil {
			return err
		}
		if target != current {
			if _, e := tx.Exec("INSERT INTO chat_flow(session,epoch) VALUES(?,1) ON CONFLICT(session) DO UPDATE SET epoch=epoch+1", current); e != nil {
				return e
			}
			if _, e := tx.Exec("UPDATE chat_work SET state='stopped',stamp=unixepoch() WHERE session=? AND state='pending'", current); e != nil {
				return e
			}
		}
		if target == "" {
			target = rand.Text()
			if _, err := tx.Exec("INSERT INTO agent_sessions(id) VALUES(?)", target); err != nil {
				return err
			}
		}
		return tx.QueryRow("UPDATE agent_chat_session SET id=? WHERE EXISTS(SELECT 1 FROM agent_sessions WHERE id=?) RETURNING id", target, target).Scan(&target)
	})
	if err != nil {
		return "", err
	}
	a.inputs.stopLinks()
	return target, nil
}

func (a *Agent) SetChatMemory(message, channel, mode string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.disclosure.chat = chatPreview{}
	switch mode {
	case "forget":
		channel = ""
	case "allow":
		_, ch, _, err := a.disclosureOwner()
		if err != nil || ch.ID != channel || channel == "" {
			return access.ErrRestricted
		}
	default:
		return ErrConflict
	}
	return a.s.transaction(func(tx *sql.Tx) error {
		return tx.QueryRow(`INSERT INTO agent_memory SELECT id,? FROM agent_chat_message WHERE id=? AND sender='user'
 ON CONFLICT(message) DO UPDATE SET channel=excluded.channel RETURNING message`, channel, message).Scan(&message)
	})
}
