package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
)

type ChatExcerpt struct {
	Kind      string `json:"kind"`
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Created   int64  `json:"created"`
	Text      string `json:"text"`
	Source    string `json:"source,omitempty"`
}

type chatSelection struct {
	Quotation bool     `json:"quotation,omitempty"`
	Memory    []string `json:"memory,omitempty"`
	Inputs    []string `json:"inputs,omitempty"`
}

// A displayed bubble is not evidence. Only the user's exact statement in a
// completed turn on this channel may qualify. Never replay model output.
func (a *Agent) chatContext(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool) ([]ChatExcerpt, error) {
	out, err := a.inputContext(q)
	if err != nil || !auto && len(q.Memory) == 0 {
		return out, err
	}
	return a.s.memoryTx(tx, q, o, auto, out, q.IncludeHistory && asksQuotation(q.Question))
}

func (s *Service) memoryTx(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool, out []ChatExcerpt, quotation bool) (result []ChatExcerpt, err error) {
	type match struct {
		v    ChatExcerpt
		rank int
	}
	var matches []match
	if quotation {
		return s.recentQuotation(tx, q, o, auto, out)
	}
	names, err := nameEvidenceTx(tx)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(`SELECT m.id,m.session,m.created,m.body,v.question_hash,r.sources,r.task
 FROM agent_chat_message m JOIN agent_chat_receipt r ON r.session=m.session AND r.task=m.task
 JOIN agent_chat_review v ON v.task=r.task LEFT JOIN agent_memory g ON m.id=g.message
 WHERE m.sender='user' AND r.state='completed' AND r.channel=? AND v.previous IS NULL
 AND m.seq=(SELECT min(seq) FROM agent_chat_message WHERE task=m.task AND session=m.session AND sender='user')
 AND ((m.session=? AND g.channel IS NULL) OR g.channel=?)
 ORDER BY m.seq DESC`, q.Channel, q.SessionID, q.Channel)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	seen := map[string]bool{}
	pairs := strings.Fields(store.HanPairs(normalized(q.Question)))
	terms := strings.Fields(strings.ToLower(q.Question))
	for rows.Next() {
		var v ChatExcerpt
		var hash, raw, task string
		if err := rows.Scan(&v.ID, &v.SessionID, &v.Created, &v.Text, &hash, &raw, &task); err != nil {
			return nil, err
		}
		if !auto && !slices.Contains(q.Memory, v.ID) || excluded(q.Excluded, access.Ref{Kind: "chat", ID: v.ID}) || hash != sum([]byte(v.Text)) || seen[hash] {
			continue
		}
		intent := parseIntroduction(v.Text)
		name := intent.name
		if intent.statementOnly || intent.clarify || asksQuotation(v.Text) || name != "" && names.current[task] != name {
			continue
		}
		allowed, e := s.permittedTurn(tx, q, o, raw)
		if e != nil {
			return nil, e
		}
		if !allowed {
			continue
		}
		seen[hash] = true
		v.Kind = "user"
		score := 0
		if v.SessionID == q.SessionID {
			score = 1
		}
		if name != "" && asksName(q.Question) || asksEmployment(q.Question) && employmentStatement(v.Text) {
			score += 1000
		}
		body := normalized(v.Text)
		for _, pair := range pairs {
			if strings.Contains(body, pair) {
				score += 2
			}
		}
		for _, term := range terms {
			if strings.Contains(body, term) {
				score += 4
			}
		}
		if auto && score == 0 {
			continue
		}
		matches = append(matches, match{v, score})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if auto {
		slices.SortStableFunc(matches, func(x, y match) int { return y.rank - x.rank })
		budget := 4096
		for _, m := range matches {
			if len(out) >= len(q.Inputs)+4 || len(out)+len(q.Sources) >= 32 {
				break
			}
			if len(m.v.Text) <= budget {
				out = append(out, m.v)
				budget -= len(m.v.Text)
			}
		}
	} else {
		for _, id := range q.Memory {
			j := slices.IndexFunc(matches, func(m match) bool { return m.v.ID == id })
			if j < 0 {
				return nil, access.ErrRestricted
			}
			out = append(out, matches[j].v)
		}
	}
	return out, nil
}

func (s *Service) permittedTurn(tx *sql.Tx, q ChatRequest, o *access.Owner, raw string) (bool, error) {
	var refs []access.Ref
	if json.Unmarshal([]byte(raw), &refs) != nil {
		return false, ErrConflict
	}
	if len(refs) == 0 {
		return true, nil
	}
	ds, err := o.Decisions().PrivateDecisionsTx(s.ctx, tx, q.Version, q.Channel, refs, func(r access.Ref) bool { return excluded(q.Excluded, r) })
	if err != nil {
		return false, err
	}
	return len(ds) == len(refs) && !slices.ContainsFunc(ds, func(d access.Decision) bool { return !d.Allowed }), nil
}

// Resolve "just now" in chronological order, not by relevance. Unreadable
// turns are barriers: they might be the referent. Never read a forgotten
// body to find out, and never substitute an older or cross-session turn.
// Displaying an existing receipt checks only the already pinned message.
func (s *Service) recentQuotation(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool, out []ChatExcerpt) (result []ChatExcerpt, err error) {
	scope := quotationIntent(q.Question)
	if scope == unresolvedQuote {
		if !auto {
			return nil, access.ErrRestricted
		}
		return out, nil
	}
	pinned := ""
	if !auto {
		if len(q.Memory) != 1 {
			return nil, access.ErrRestricted
		}
		if q.Question == "" {
			pinned = q.Memory[0]
		}
	}
	rows, err := tx.Query(`SELECT m.id,m.created,v.question_hash,r.sources,
 r.channel=?1 AND (g.channel IS NULL OR g.channel=?1)
 FROM agent_chat_message m JOIN agent_chat_receipt r ON r.session=m.session AND r.task=m.task
 JOIN agent_chat_review v ON v.task=r.task LEFT JOIN agent_memory g ON m.id=g.message
 WHERE m.session=?2 AND m.sender='user' AND r.state='completed' AND v.previous IS NULL
 AND (?3='' OR m.id=?3)
 AND m.seq=(SELECT min(seq) FROM agent_chat_message WHERE task=m.task AND session=m.session AND sender='user')
 ORDER BY m.seq DESC`, q.Channel, q.SessionID, pinned)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		v := ChatExcerpt{SessionID: q.SessionID, Kind: "user", Source: "本会话原话，非已确认事实"}
		var hash, raw string
		var allowed bool
		if e := rows.Scan(&v.ID, &v.Created, &hash, &raw, &allowed); e != nil {
			return nil, e
		}
		if !allowed || excluded(q.Excluded, access.Ref{Kind: "chat", ID: v.ID}) {
			break
		}
		ok, e := s.permittedTurn(tx, q, o, raw)
		if e != nil {
			return nil, e
		}
		if !ok {
			break
		}
		if e = tx.QueryRow("SELECT body FROM agent_chat_message WHERE id=?", v.ID).Scan(&v.Text); e != nil {
			return nil, e
		}
		if hash != sum([]byte(v.Text)) {
			break
		}
		if pinned == "" {
			match, unclear := scope.target(v.Text)
			if unclear {
				break
			}
			if !match {
				continue
			}
		}
		if !auto && v.ID != q.Memory[0] {
			return nil, access.ErrRestricted
		}
		if len(out)+len(q.Sources) >= 32 || len(v.Text) > 4096 {
			break
		}
		return append(out, v), nil
	}
	if e := rows.Err(); e != nil {
		return nil, e
	}
	if !auto {
		return nil, access.ErrRestricted
	}
	return out, nil
}

// A pending operation that used history must still have its original memory
// permission when opened or applied. No message body is stored in a receipt.
func (s *Service) checkMemoryTx(tx *sql.Tx, task string, o *access.Owner) error {
	return s.checkMemoryExceptTx(tx, task, o, nil)
}

func (s *Service) checkMemoryExceptTx(tx *sql.Tx, task string, o *access.Owner, omit []access.Ref) error {
	q := ChatRequest{Excluded: omit}
	var raw string
	err := tx.QueryRow(`SELECT r.session,r.channel,r.version,c.ids FROM agent_context c JOIN agent_chat_receipt r ON c.task=r.task WHERE c.task=?`, task).Scan(&q.SessionID, &q.Channel, &q.Version, &raw)
	if err == sql.ErrNoRows {
		return nil
	}
	var selection chatSelection
	if err != nil || json.Unmarshal([]byte(raw), &selection) != nil {
		return access.ErrRestricted
	}
	for _, id := range selection.Inputs {
		if excluded(omit, access.Ref{ID: id}) {
			return access.ErrRestricted
		}
	}
	q.Memory = selection.Memory
	if len(q.Memory) == 0 {
		return nil
	}
	_, err = s.memoryTx(tx, q, o, false, nil, selection.Quotation)
	return err
}

// A captured utterance and the displayed user message have different IDs.
// Pair only exact copies made by a completed receipt in the same session,
// including review-only retries. Never infer identity from text globally.
type capturedMessage struct {
	message, source access.Ref
	forgotten       bool
}

func capturedMessages(tx *sql.Tx, channel string) ([]capturedMessage, error) {
	rows, e := tx.Query(`SELECT DISTINCT m.id,c.id,g.channel IS NOT NULL AND g.channel<>?
 FROM agent_chat_receipt r JOIN conversation_message c ON c.session_id=r.batch
 JOIN agent_chat_message m ON m.session=r.session AND m.sender='user' AND m.body=c.body
 LEFT JOIN agent_memory g ON g.message=m.id
 WHERE r.state='completed'`, channel)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(row *sql.Rows) (v capturedMessage, err error) {
		v.message.Kind = "chat"
		v.message.Revision = 1
		v.source.Kind = "conversation_message"
		v.source.Revision = 1
		err = row.Scan(&v.message.ID, &v.source.ID, &v.forgotten)
		return
	})
}

func mirrorExclusions(excludedRefs []access.Ref, pairs []capturedMessage) []access.Ref {
	out := slices.Clone(excludedRefs)
	for _, pair := range pairs {
		if excluded(excludedRefs, pair.message) {
			out = append(out, pair.source)
		}
		if excluded(excludedRefs, pair.source) {
			out = append(out, pair.message)
		}
	}
	return out
}
