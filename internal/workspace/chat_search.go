package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

type ChatQuery struct {
	Query     string       `json:"query"`
	SessionID string       `json:"sessionId,omitempty"`
	Excluded  []access.Ref `json:"excluded,omitempty"`
	Channel   string       `json:"channel,omitempty"`
	Version   string       `json:"version,omitempty"`
	Kinds     []string     `json:"kinds,omitempty"`
	Cursor    string       `json:"cursor,omitempty"`
}
type ChatHit struct {
	Locator   string     `json:"locator"`
	State     string     `json:"state"`
	At        int64      `json:"at,omitempty"`
	Ref       access.Ref `json:"ref"`
	Title     string     `json:"label"`
	Snippet   string     `json:"snippet"`
	SessionID string     `json:"sessionId,omitempty"`
}
type ChatPage struct {
	Hits       []ChatHit `json:"items"`
	Next       string    `json:"nextCursor,omitempty"`
	Incomplete bool      `json:"incomplete"`
}

// Search owner-visible projections only. Results never supply model context:
// the private gate separately resolves exact selections on every turn.
func (a *Agent) SearchChat(q ChatQuery) (ChatPage, error) {
	var page ChatPage
	if !required(q.Query, 256) || len(q.Kinds) > 64 || len(q.Excluded) > 128 {
		return page, ErrConflict
	}
	terms := strings.Fields(strings.ToLower(q.Query))
	has := func(k string) bool { return len(q.Kinds) == 0 || slices.Contains(q.Kinds, k) }
	var hits []ChatHit
	add := func(h ChatHit, body string) {
		if excluded(q.Excluded, h.Ref) {
			return
		}
		h.State = "local"
		h.Locator = h.Ref.Kind + "/" + h.Ref.ID
		text := strings.ToLower(h.Title + " " + body)
		for _, term := range terms {
			if !strings.Contains(text, term) {
				return
			}
		}
		start := 0
		if i := strings.Index(strings.ToLower(body), terms[0]); i > 0 {
			start = max(0, len([]rune(strings.ToLower(body)[:i]))-24)
		}
		runes := []rune(body)
		h.Snippet = string(runes[start:min(len(runes), start+120)])
		hits = append(hits, h)
	}
	err := a.s.readRecall(func(r *recallRead) (err error) {
		if q.SessionID != "" {
			if e := checkChatSession(r.tx, q.SessionID); e != nil {
				return e
			}
		}
		can, err := access.New(a.s.db, adapters()).Decisions().LocalReaderTx(a.s.ctx, r.tx)
		if err != nil {
			return err
		}
		scan := func(sqlText string, local bool) (err error) {
			rows, e := r.tx.Query(sqlText)
			if e != nil {
				return e
			}
			defer func() { err = errors.Join(err, rows.Close()) }()
			for rows.Next() {
				var h ChatHit
				var value sql.NullString
				cols := []any{&h.Ref.Kind, &h.Ref.ID, &h.Ref.Revision, &h.Ref.Part, &h.Title, &value, &h.SessionID}
				if local {
					cols = append(cols, &h.At)
				}
				if e := rows.Scan(cols...); e != nil {
					return e
				}
				if !has(h.Ref.Kind) || !local && !can(h.Ref) {
					continue
				}
				add(h, value.String)
			}
			return rows.Err()
		}
		if has("document") || has("entity") || has("work_item") || has("exchange") || has("commitment") {
			if err := scan(`SELECT kind,id,revision,'',title,body,'' FROM search_projection ORDER BY kind,id`, false); err != nil {
				return err
			}
		}
		for _, spec := range resourceSpecs {
			if !has(spec.kind) || slices.Contains([]string{"entity", "exchange", "commitment", "work_item", "summary"}, spec.kind) {
				continue
			}
			query := spec.query
			if spec.kind == "canvas_element" {
				query = `SELECT c.id,c.revision,e.id,c.title,e.body->>'$.label' FROM canvas c JOIN canvas_element e ON c.id=e.canvas_id WHERE coalesce(e.body->>'$.hidden',0)=0 AND coalesce(e.body->>'$.stale',0)=0`
			}
			if err := scan("WITH rows(id,rev,part,label,body) AS ("+query+") SELECT '"+spec.kind+"',id,rev,part,label,body,'' FROM rows ORDER BY id,part", false); err != nil {
				return err
			}
		}
		if has("event") || has("reminder") {
			// Rejoin the live subject instead of trusting the event snapshot.
			rows, e := r.tx.Query(`SELECT e.id,e.kind,p.kind,p.id,p.revision,p.title
 FROM local_event e JOIN search_projection p ON p.kind=e.subject_type AND p.id=e.subject_id
 ORDER BY e.occurred_at DESC,e.id`)
			if e != nil {
				return e
			}
			defer func() { err = errors.Join(err, rows.Close()) }()
			for rows.Next() {
				var subject access.Ref
				var h ChatHit
				var kind string
				if e = rows.Scan(&h.Ref.ID, &kind, &subject.Kind, &subject.ID, &subject.Revision, &h.Title); e != nil {
					return e
				}
				if !can(subject) {
					continue
				}
				h.Ref.Kind = "event"
				if kind == "reminder" {
					h.Ref.Kind = "reminder"
				}
				h.Ref.Revision = subject.Revision
				if has(h.Ref.Kind) {
					add(h, kind)
				}
			}
			if e = rows.Err(); e != nil {
				return e
			}
		}
		if has("chat") {
			if err := scan(`SELECT 'chat',id,1,'','原话',body,session,created FROM agent_chat_message WHERE sender='user' ORDER BY seq DESC`, true); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return ChatPage{}, err
	}
	if has("report") {
		a.mu.Lock()
		defer a.mu.Unlock()
		for _, saved := range a.disclosure.reports {
			report, e := a.viewSaved(saved)
			if e == nil {
				add(ChatHit{Ref: access.Ref{Kind: "report", ID: report.Token, Revision: 1}, Title: "受众报告"}, report.Body)
			}
		}
	}
	cursor := q.Cursor
	q.Cursor = ""
	data, err := json.Marshal([]any{q, hits})
	if err != nil {
		return ChatPage{}, err
	}
	digest := sum(data)
	start := 0
	if cursor != "" {
		key, index, ok := strings.Cut(cursor, ".")
		start, err = strconv.Atoi(index)
		if !ok || err != nil || key != digest || start <= 0 || start >= len(hits) || start%50 != 0 {
			return ChatPage{}, ErrConflict
		}
	}
	end := min(len(hits), start+50)
	page.Hits = append([]ChatHit{}, hits[start:end]...)
	if end < len(hits) {
		page.Next = digest + "." + strconv.Itoa(end)
	}
	// Event snapshots may contain external fields. Never search their raw JSON.
	page.Incomplete = len(q.Kinds) == 0 || slices.ContainsFunc(q.Kinds, func(k string) bool {
		return k != "report" && k != "chat" && k != "document" && !slices.ContainsFunc(resourceSpecs, func(s resourceSpec) bool { return s.kind == k && k != "summary" })
	})
	return page, nil
}
