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
	Page      *lookupPage  `json:"page,omitempty"`
	Remember  bool         `json:"remember,omitempty"`
	Audience  []string     `json:"audience,omitempty"`
	Lookup    *modelLookup `json:"lookup,omitempty"`
	Used      modelLookup  `json:"used,omitempty"`
	Excluded  []access.Ref `json:"excluded,omitempty"`
	Topic     string       `json:"topic,omitempty"`
	NameHash  string       `json:"nameHash,omitempty"`
	Quotation bool         `json:"quotation,omitempty"`
	Memory    []string     `json:"memory,omitempty"`
	Inputs    []string     `json:"inputs,omitempty"`
}

// A displayed bubble is not evidence. Only the user's exact statement in a
// completed turn on this channel may qualify. Never replay model output.
func (a *Agent) chatContext(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool) ([]ChatExcerpt, error) {
	lookup, err := readLookup(tx, q)
	if err != nil {
		return nil, err
	}
	if q.ReviewOf != "" {
		frozen, e := loadReview(tx, q)
		if e != nil {
			return nil, e
		}
		lookup = frozen.Used
	}
	out, err := a.inputContext(q)
	if err != nil || !auto && len(q.Memory) == 0 || lookup.Scope == "" && len(q.Memory) == 0 {
		return out, err
	}

	return a.s.memoryTx(tx, q, o, auto, out, lookup)
}

func (s *Service) memoryTx(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool, out []ChatExcerpt, lookup modelLookup) (result []ChatExcerpt, err error) {
	if len(q.Audience) > 0 {
		if len(q.Memory) != 0 {
			return nil, access.ErrRestricted
		}
		return out, nil
	}
	if lookup.Scope == "project" || lookup.Scope == "workspace" {
		if lookup.History == "" {
			if len(q.Memory) > 0 {
				return nil, access.ErrRestricted
			}
			return out, nil
		}
		lookup = modelLookup{Scope: "history", Query: lookup.History}
	}
	type match struct {
		v    ChatExcerpt
		rank int
	}
	var matches []match
	if lookup.quotation() {
		return s.recentQuotation(tx, q, o, auto, out, lookup)
	}
	names, err := nameEvidenceTx(tx)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(`SELECT m.id,m.session,m.created,v.question_hash,r.sources,r.task,coalesce(json_extract(c.ids,'$.topic'),''),b.state IS 'applied',v.outcome
 FROM agent_chat_message m JOIN agent_chat_receipt r ON r.session=m.session AND r.task=m.task
 JOIN agent_chat_review v ON v.task=r.task LEFT JOIN agent_memory g ON m.id=g.message
 LEFT JOIN agent_context c ON c.task=r.task LEFT JOIN proposal_batch b ON b.id=r.batch WHERE m.sender='user' AND r.state='completed' AND r.channel=? AND v.previous IS NULL AND json_extract(c.ids,'$.audience') IS NULL
 AND m.seq=(SELECT min(seq) FROM agent_chat_message WHERE task=m.task AND session=m.session AND sender='user')
 AND ((m.session=? AND g.channel IS NULL) OR g.channel=?)
 ORDER BY m.seq DESC`, q.Channel, q.SessionID, q.Channel)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	seen := map[string]bool{}
	pairs := strings.Fields(store.HanPairs(normalized(lookup.Query)))
	terms := strings.Fields(strings.ToLower(lookup.Query))
	for rows.Next() {
		var v ChatExcerpt
		var hash, raw, task, topic, outcome string
		var applied bool
		if err := rows.Scan(&v.ID, &v.SessionID, &v.Created, &hash, &raw, &task, &topic, &applied, &outcome); err != nil {
			return nil, err
		}
		if !auto && !slices.Contains(q.Memory, v.ID) || excluded(q.Excluded, access.Ref{Kind: "chat", ID: v.ID}) || seen[hash] || hash == sum([]byte(q.Question)) {
			continue
		}
		if outcome == "lookup" {
			round, e := s.completedLookup(tx, q, o, task, v.SessionID, hash)
			if e != nil {
				return nil, e
			}
			if !round.complete || !round.allowed {
				continue
			}
			topic = round.topic
		}
		isName := topic == "correct" || topic == "introduce"
		if isName && names.current[task] == "" || topic == "mention" || topic == "mentionCorrection" {
			continue
		}
		switch lookup.Scope {
		case "profile":
			if !isName && !(topic == "employment" && applied) {
				continue
			}
		case "currentName":
			if !isName {
				continue
			}
		case "employment":
			if topic != "employment" || !applied {
				continue
			}
		case "history":
		case "":
			if auto {
				return nil, access.ErrRestricted
			}
		default:
			return nil, access.ErrRestricted
		}
		allowed, e := s.permittedTurn(tx, q, o, raw)
		if e != nil {
			return nil, e
		}
		if !allowed {
			continue
		}
		if e = tx.QueryRow("SELECT body FROM agent_chat_message WHERE id=?", v.ID).Scan(&v.Text); e != nil {
			return nil, e
		}
		if hash != sum([]byte(v.Text)) {
			continue
		}
		seen[hash] = true
		v.Kind = "user"
		score := 0
		if lookup.Scope != "history" {
			score = 1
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
		if score == 0 {
			continue
		}
		matches = append(matches, match{v, score})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if auto {
		slices.SortStableFunc(matches, func(x, y match) int { return y.rank - x.rank })
		// PlanChat packs the authorized ranking after loading manual parts,
		// so the final JSON and Pi budgets determine the page boundary.
		if lookup.Scope == "history" {
			for _, m := range matches {
				out = append(out, m.v)
			}
			return out, nil
		}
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

// A lookup is a request for another call, not an answer. Only its root
// message is quotable. Follow the unique successor chain without reading
// message bodies. A completed but inaccessible chain is a quotation barrier.
type lookupRound struct {
	complete, allowed bool
	topic             string
}

func (s *Service) completedLookup(tx *sql.Tx, q ChatRequest, o *access.Owner, root, session, hash string) (lookupRound, error) {
	round := lookupRound{allowed: true}
	// Repeating a quotation must not move the anchor to the request
	// for the quotation itself. Use the recorded tool scope, never text.
	onlyQuotes := true
	task := root
	seen := map[string]bool{}
	for !seen[task] {
		if task == q.LookupOf || task == q.ReviewOf || task == q.Task {
			return lookupRound{}, nil
		}
		seen[task] = true
		var raw, next, outcome, state string
		var allowed, quotation bool
		err := tx.QueryRow(`SELECT v.task,r.state,v.outcome,r.sources,coalesce(json_extract(c.ids,'$.topic'),''),
         json_extract(c.ids,'$.quotation') IS 1,
         r.channel=? AND r.session=? AND v.question_hash=? AND json_extract(c.ids,'$.audience') IS NULL
         FROM agent_chat_review v JOIN agent_chat_receipt r ON r.task=v.task
         JOIN agent_context c ON c.task=r.task WHERE v.previous=?`, q.Channel, session, hash, task).Scan(&next, &state, &outcome, &raw, &round.topic, &quotation, &allowed)
		if errors.Is(err, sql.ErrNoRows) {
			return lookupRound{}, nil
		}
		if err != nil {
			return lookupRound{}, err
		}
		if state != "completed" || next == q.Task {
			return lookupRound{}, nil
		}
		onlyQuotes = onlyQuotes && quotation
		round.allowed = round.allowed && allowed
		if round.allowed {
			round.allowed, err = s.permittedTurn(tx, q, o, raw)
			if err != nil {
				return lookupRound{}, err
			}
		}
		if outcome != "lookup" {
			round.complete = !onlyQuotes
			return round, nil
		}
		task = next
	}
	return lookupRound{}, ErrConflict
}

// Resolve "just now" in chronological order, not by relevance. Unreadable
// turns are barriers: they might be the referent. Never read a forgotten
// body to find out, and never substitute an older or cross-session turn.
// Displaying an existing receipt checks only the already pinned message.
func (s *Service) recentQuotation(tx *sql.Tx, q ChatRequest, o *access.Owner, auto bool, out []ChatExcerpt, lookup modelLookup) (result []ChatExcerpt, err error) {
	pinned := ""
	if !auto {
		if len(q.Memory) != 1 {
			return nil, access.ErrRestricted
		}
		if q.Question == "" {
			pinned = q.Memory[0]
		}
	}
	rows, err := tx.Query(`SELECT m.id,m.created,v.question_hash,r.sources,coalesce(json_extract(meta.ids,'$.topic'),''),v.outcome,r.task,
 r.channel=?1 AND (g.channel IS NULL OR g.channel=?1)
 FROM agent_chat_message m JOIN agent_chat_receipt r ON r.session=m.session AND r.task=m.task
 JOIN agent_chat_review v ON v.task=r.task LEFT JOIN agent_memory g ON m.id=g.message
 LEFT JOIN agent_context meta ON meta.task=r.task WHERE m.session=?2 AND m.sender='user' AND r.state='completed' AND v.previous IS NULL AND json_extract(meta.ids,'$.audience') IS NULL
 AND (?3='' OR m.id=?3)
 AND m.seq=(SELECT min(seq) FROM agent_chat_message WHERE task=m.task AND session=m.session AND sender='user')
 ORDER BY m.seq DESC`, q.Channel, q.SessionID, pinned)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		v := ChatExcerpt{SessionID: q.SessionID, Kind: "user", Source: "本会话原话，非已确认事实"}
		var hash, raw, topic, outcome, task string
		var allowed bool
		if e := rows.Scan(&v.ID, &v.Created, &hash, &raw, &topic, &outcome, &task, &allowed); e != nil {
			return nil, e
		}
		if outcome == "lookup" {
			round, e := s.completedLookup(tx, q, o, task, v.SessionID, hash)
			if e != nil {
				return nil, e
			}
			if !round.complete {
				continue
			}
			allowed = allowed && round.allowed
			topic = round.topic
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
			switch lookup.Scope {
			case "lastCorrection":
				if topic != "correct" && topic != "mentionCorrection" {
					continue
				}
			case "lastName":
				if topic != "correct" && topic != "introduce" && topic != "mention" && topic != "mentionCorrection" {
					continue
				}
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
	var raw, sources string
	err := tx.QueryRow(`SELECT r.session,r.channel,r.version,c.ids,r.sources FROM agent_context c JOIN agent_chat_receipt r ON c.task=r.task WHERE c.task=?`, task).Scan(&q.SessionID, &q.Channel, &q.Version, &raw, &sources)
	if err == sql.ErrNoRows {
		return nil
	}
	var selection chatSelection
	if err != nil || json.Unmarshal([]byte(raw), &selection) != nil {
		return access.ErrRestricted
	}
	if len(selection.Audience) > 0 {
		q.Audience = selection.Audience
		if json.Unmarshal([]byte(sources), &q.Sources) != nil {
			return access.ErrRestricted
		}
		current, e := o.Decisions().AuthorizeTx(s.ctx, tx, q.processing(), q.Sources)
		if e != nil || current != q.Version {
			return access.ErrRestricted
		}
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
	if selection.Quotation {
		selection.Used.Scope = "lastStatement"
	}
	_, err = s.memoryTx(tx, q, o, false, nil, selection.Used)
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

// The display queue and the model receipt commit independently. Whichever
// transaction runs last can pair the original message with its approval.
// Replays cannot grant a second message or overwrite a forget tombstone.
func rememberCompletedTurn(tx *sql.Tx, session, task string) error {
	var id, body, hash, channel string
	err := tx.QueryRow(`SELECT m.id,m.body,v.question_hash,r.channel
 FROM agent_chat_receipt r JOIN agent_chat_review v ON v.task=r.task
 JOIN agent_context c ON c.task=r.task
 JOIN agent_chat_message m ON m.session=r.session AND m.task=r.task
 WHERE r.session=? AND r.task=? AND r.state='completed' AND v.previous IS NULL
 AND json_extract(c.ids,'$.remember')=1 AND m.sender='user'
 ORDER BY m.seq LIMIT 1`, session, task).Scan(&id, &body, &hash, &channel)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if hash != sum([]byte(body)) {
		return nil
	}
	_, err = tx.Exec("INSERT INTO agent_memory(message,channel) VALUES(?,?) ON CONFLICT(message) DO NOTHING", id, channel)
	return err
}
