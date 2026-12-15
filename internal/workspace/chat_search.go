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
	From      int64        `json:"from,omitempty"`
	Until     int64        `json:"until,omitempty"`
	States    []string     `json:"states,omitempty"`
	Semantic  bool         `json:"semantic,omitempty"`
	Query     string       `json:"query"`
	SessionID string       `json:"sessionId,omitempty"`
	Excluded  []access.Ref `json:"excluded,omitempty"`
	Channel   string       `json:"channel,omitempty"`
	Version   string       `json:"version,omitempty"`
	Kinds     []string     `json:"kinds,omitempty"`
	Cursor    string       `json:"cursor,omitempty"`
}
type ChatHit struct {
	staleLink     bool        // A visible gap, never an openable result.
	identityMatch bool        // Query-local only. Never part of a locator or the desktop contract.
	Anchor        *access.Ref `json:"anchor,omitempty"`
	Locator       string      `json:"locator"`
	State         string      `json:"state"`
	At            int64       `json:"at,omitempty"`
	Ref           access.Ref  `json:"ref"`
	Title         string      `json:"label"`
	Snippet       string      `json:"snippet"`
	SessionID     string      `json:"sessionId,omitempty"`
}
type ChatPage struct {
	Mode       string    `json:"mode,omitempty"`
	Hits       []ChatHit `json:"items"`
	Next       string    `json:"nextCursor,omitempty"`
	Incomplete bool      `json:"incomplete"`
}

// Search owner-visible projections only. Results never supply model context:
// the private gate separately resolves exact selections on every turn.
func (a *Agent) SearchChat(q ChatQuery) (ChatPage, error) {
	var page ChatPage
	if !required(q.Query, 256) || len(q.States) > 64 || q.Until != 0 && q.Until <= q.From || len(q.Kinds) > 64 || len(q.Excluded) > 128 {
		return page, ErrConflict
	}
	match := newFactText(q.Query)
	terms := match.terms

	var hits, related []ChatHit
	page.Mode = "keyword"
	err := a.visitChat(q, &page.Incomplete, func(h ChatHit, body string, vector bool) {
		if len(q.States) == 0 && !h.defaultCandidate() {
			return
		}
		text := strings.ToLower(h.Title + " " + body)
		exact := h.identityMatch || match.all(text)
		if vector {
			page.Mode = "hybrid"
		}
		if !exact && !(q.Semantic && (vector || relatedTerms(text, terms))) {
			return
		}
		if h.staleLink {
			page.Incomplete = true
			return
		}
		h.Snippet = match.snippet(body)
		if exact {
			hits = append(hits, h)
		} else {
			related = append(related, h)
		}
	})
	if err != nil {
		return ChatPage{}, err
	}
	hits = append(hits, related...)
	cursor := q.Cursor
	q.Cursor = ""
	data, err := json.Marshal([]any{q, hits, page.Incomplete})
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
	return page, nil
}

type ChatOriginal struct {
	Hit  ChatHit `json:"hit"`
	Body string  `json:"body"`
}

// Resolve a search result from live data. Never accept a caller-supplied text,
// session, label, or a document path as proof of origin.
func (a *Agent) OpenChatHit(ref access.Ref, locator string) (ChatOriginal, error) {
	var out ChatOriginal
	if len(locator) != 64 || ref.ID == "" {
		return out, ErrConflict
	}
	err := a.visitChat(ChatQuery{Kinds: []string{ref.Kind}}, new(bool), func(h ChatHit, body string, _ bool) {
		if h.Ref == ref && h.Locator == locator {
			out = ChatOriginal{h, body}
		}
	})
	if err != nil {
		return ChatOriginal{}, err
	}
	if out.Hit.Locator == "" {
		return ChatOriginal{}, access.ErrRestricted
	}
	return out, nil
}

type chatVisitor func(ChatHit, string, bool)

func (a *Agent) visitChat(q ChatQuery, partial *bool, visit chatVisitor) error {
	has := func(k string) bool { return len(q.Kinds) == 0 || slices.Contains(q.Kinds, k) }
	for _, k := range q.Kinds {
		switch k {
		case "report", "paragraph", "event", "inbox":
		default:
			if !slices.ContainsFunc(chatProjections, func(p chatProjection) bool { return p.kind == k }) {
				*partial = true
			}
		}
	}
	var reports []savedReport
	if has("report") {
		a.mu.Lock()
		reports = slices.Clone(a.disclosure.reports)
		a.mu.Unlock()
	}
	var epoch, policy int64
	var encodeErr error
	// A child exclusion hides projections that include the entire document.
	masked := map[string]bool{}
	for _, x := range q.Excluded {
		if x.Part != "" {
			masked[x.ID] = true
		}
	}
	eligible := func(h ChatHit) bool {
		if excluded(q.Excluded, h.Ref) || len(q.States) > 0 && !slices.Contains(q.States, h.State) || q.From != 0 && h.At < q.From || q.Until != 0 && (h.At == 0 || h.At >= q.Until) {
			return false
		}
		if encodeErr != nil || masked[h.Ref.ID] && (h.Ref.Part == "" || h.Ref.Kind == "attachment") || h.Anchor != nil && masked[h.Anchor.ID] {
			return false
		}
		return true
	}
	add := func(h ChatHit, body string, semantic bool) {
		if !eligible(h) {
			return
		}
		if h.staleLink {
			// Let the query filter decide whether the gap is relevant.
			// No locator can be issued for a superseded endpoint.
			visit(h, body, false)
			return
		}
		key, err := json.Marshal([]any{epoch, policy, h, sum([]byte(body))})
		if err != nil {
			encodeErr = err
			return
		}
		h.Locator = sum(key)
		visit(h, body, semantic)
	}
	err := a.s.readRecall(func(r *recallRead) error {
		if q.SessionID != "" {
			if e := checkChatSession(r.tx, q.SessionID); e != nil {
				return e
			}
		}
		if e := r.tx.QueryRow("SELECT value,(SELECT max(version) FROM access_policy) FROM access_epoch WHERE id=1").Scan(&epoch, &policy); e != nil {
			return e
		}
		if len(q.Excluded) > 0 {
			pairs, e := capturedMessages(r.tx, q.Channel)
			if e != nil {
				return e
			}
			q.Excluded = mirrorExclusions(q.Excluded, pairs)
		}
		can, proof, e := access.New(a.s.db, adapters()).Decisions().LocalReaderTx(a.s.ctx, r.tx, func(ref access.Ref) bool { return excluded(q.Excluded, ref) })
		if e != nil {
			return e
		}
		if has("chat") {
			if err := a.searchAnswers(r.tx, q.Excluded, can, add); err != nil {
				return err
			}
		}
		if has("event") || has("inbox") {
			if err := searchActivity(r.tx, q, proof, can, has, func(h ChatHit, body string, gap bool) {
				if gap && eligible(h) {
					*partial = true
				}
				if body != "" {
					add(h, body, false)
				}
			}); err != nil {
				return err
			}
		}
		reports = slices.DeleteFunc(reports, func(saved savedReport) bool {
			return slices.ContainsFunc(saved.metadata.Sources, func(r access.Ref) bool { return !can(r) })
		})
		semantic, e := semanticDocs(r.tx, q, can)
		if e != nil {
			return e
		}
		for _, p := range chatProjections {
			if !has(p.kind) && !(p.kind == "document" && has("paragraph")) {
				continue
			}
			e := p.scan(r.tx, can, q.Query, func(h ChatHit, body string, _ bool) {
				if has(p.kind) {
					add(h, body, semantic[h.Ref.ID] && p.kind == "document")
				}
				if p.kind == "document" && has("paragraph") {
					h.Ref.Kind = "paragraph"
					for j, part := range strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n\n") {
						h.Ref.Part = strconv.Itoa(j + 1)
						if can(h.Ref) {
							add(h, part, false)
						}
					}
				}
			})
			if e != nil {
				return e
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if has("report") {
		a.mu.Lock()
		defer a.mu.Unlock()
		for _, saved := range reports {
			report, e := a.viewSaved(saved)
			if e != nil || slices.ContainsFunc(report.Sources, func(r access.Ref) bool { return excluded(q.Excluded, r) }) {
				continue
			}
			add(ChatHit{Ref: access.Ref{Kind: "report", ID: report.Token, Revision: 1}, Title: "受众报告", State: "generated"}, report.Body, false)
		}
	}
	return encodeErr
}

func (p chatProjection) scan(tx *sql.Tx, can func(access.Ref) bool, query string, visit chatVisitor) (err error) {
	var args []any
	var matches func(string) bool
	if p.kind == "entity" || p.kind == "project_link" {
		matches = identityMatcher(query, false)
		args = []any{now()}
	}
	rows, err := tx.Query("SELECT * FROM ("+p.query+") ORDER BY 1,3,7", args...)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	columns, err := rows.Columns()
	if err != nil {
		return err
	}
	for rows.Next() {
		var h ChatHit
		h.Ref.Kind = p.kind
		var body, state sql.NullString
		var aliases string
		var at sql.NullInt64
		cols := []any{&h.Ref.ID, &h.Ref.Revision, &h.Ref.Part, &h.Title, &body, &at, &state}
		switch len(columns) {
		case 8:
			if p.kind == "entity" {
				cols = append(cols, &aliases)
			} else {
				cols = append(cols, &h.SessionID)
			}
		case 10, 12:
			h.Anchor = &access.Ref{}
			cols = append(cols, &h.Anchor.Kind, &h.Anchor.ID, &h.Anchor.Revision)
			if p.kind == "project_link" {
				cols = append(cols, &aliases, &h.staleLink)
			}
		}
		if err := rows.Scan(cols...); err != nil {
			return err
		}
		if h.Anchor != nil && !can(*h.Anchor) {
			continue
		}
		if p.gate != "" {
			key := h.Ref
			if p.gate != p.kind {
				key.Kind = p.gate
				key.Part = ""
			}
			if !can(key) {
				continue
			}
		}
		if p.kind == "project_link" && !can(access.Ref{Kind: "work_field", ID: h.Ref.ID, Revision: h.Ref.Revision, Part: "title"}) {
			continue
		}
		if matches != nil {
			var names []string
			if err := json.Unmarshal([]byte(aliases), &names); err != nil {
				return err
			}
			h.identityMatch = matches(h.Title) || slices.ContainsFunc(names, matches)
			if p.kind == "entity" {
				body.String += "\n" + strings.Join(names, "\n")
			}
		}
		h.At, h.State = at.Int64, state.String
		visit(h, body.String, false)
	}
	return rows.Err()
}

// Local synonym expansion preserves AND between terms. It does not invoke an
// embedding endpoint or make an excluded source eligible for processing.
var chatTerms = [][]string{{"答应", "承诺", "约定"}, {"会议", "开会", "会上", "纪要"}, {"等回复", "等待回复", "待回复", "waiting"}, {"受阻", "阻塞", "blocked"}, {"姓名", "名字", "叫什么"}, {"职位", "岗位", "职务"}, {"任职", "入职", "就职"}, {"到期", "截止", "期限"}}

func relatedTerms(body string, terms []string) bool {
	for _, term := range terms {
		if strings.Contains(body, term) {
			continue
		}
		found := false
		for _, group := range chatTerms {
			if slices.Contains(group, term) && slices.ContainsFunc(group, func(t string) bool { return strings.Contains(body, t) }) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// Only use an exact, already local query vector from the active space.
// Join live chunks on every search; the vector cache never confers access.
func semanticDocs(tx *sql.Tx, q ChatQuery, can func(access.Ref) bool) (out map[string]bool, err error) {
	if !q.Semantic || q.Query == "" {
		return nil, nil
	}
	rows, err := tx.Query(`SELECT c.doc,c.rev,a.vector,b.vector FROM settings s JOIN embedding a ON a.space_id=s.value AND a.input_hash=? JOIN embedding b ON b.space_id=a.space_id JOIN current_chunk c ON c.quote_hash=b.input_hash WHERE s.key='embedding.active'`, sum([]byte(q.Query)))
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	out = map[string]bool{}
	for rows.Next() {
		ref := access.Ref{Kind: "document"}
		var x, y []byte
		if e := rows.Scan(&ref.ID, &ref.Revision, &x, &y); e != nil {
			return nil, e
		}
		if can(ref) && len(x) > 0 && len(x) == len(y) && len(x)%4 == 0 && len(x) <= 32768 && cosine(x, y) >= 0.75 {
			out[ref.ID] = true
		}
	}
	return out, rows.Err()
}

func (q factText) snippet(body string) string {
	start := 0
	if i := strings.Index(strings.ToLower(body), q.terms[0]); i > 0 {
		start = max(0, len([]rune(strings.ToLower(body)[:i]))-24)
	}
	runes := []rune(body)
	return string(runes[start:min(len(runes), start+120)])
}
