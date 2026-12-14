package workspace

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/store"
)

// Model suggestions are declarative. Only the native canvas service can
// resolve names to IDs, validate geometry and commit an approved patch.
type Drawing struct {
	Target  string          `json:"target"`
	Title   string          `json:"title"`
	Changes []DrawingChange `json:"changes"`
}
type DrawingChange struct {
	Action string `json:"action"`
	Label  string `json:"label"`
	Value  string `json:"value"`
	Parent string `json:"parent"`
}

const drawingPolicy = `For an explicit canvas request, use codesk_stage once with {"item":{"canvas":{"target":"new","title":"...","changes":[{"action":"heading","label":"Overview"},{"action":"node","label":"..."},{"action":"line","label":"from label","value":"to label"}]}}}. Target is new, last (only explicit follow-up), or a named board title. Use exact names from authorized sources. For factual diagrams, use current affiliations only for grouping, never to infer lines. Use only directed, sourced relations for lines. Quote notes exactly or omit them. Actions node, group, note, text add a label with optional parent group name. left/right move a named element. rename changes label to value. remove deletes a named element. removeLine deletes the last added line. The title field names a NEW board only. Always create exactly one heading as separate native text for a new board. To change the title inside a drawing, use {"action":"heading","label":"exact new wording"} on an existing target, never title or rename. Board renaming is a separate management action. Ask for clarification if ambiguous. Never invent records or imply a commit. Do not stage unrelated records.`

func parseDrawing(raw []byte, question string, parts []string) (*Drawing, error) {
	return parseDrawingWithSources(raw, question, parts, nil)
}

func parseDrawingWithSources(raw []byte, question string, parts []string, refs []access.Ref) (*Drawing, error) {
	var req struct {
		Item struct {
			Canvas    Drawing `json:"canvas"`
			Temporary string  `json:"temporary,omitempty"`
		} `json:"item"`
	}
	if decodeArgs(raw, &req) != nil {
		return nil, errProposal
	}
	d := req.Item.Canvas
	if !required(d.Target, 512) || len(d.Title) > 512 || len(d.Changes) == 0 || len(d.Changes) > 64 {
		return nil, errProposal
	}
	if d.Target == "new" && !required(d.Title, 512) || d.Target != "new" && d.Title != "" {
		return nil, errClarify
	}
	if d.Target != "new" && d.Target != "last" && !strings.Contains(question, d.Target) {
		return nil, errClarify
	}
	hasHeading := false
	for _, v := range d.Changes {
		if len(v.Label) > 512 || len(v.Value) > 512 || len(v.Parent) > 512 || internalText.MatchString(v.Label+v.Value) {
			return nil, errProposal
		}
		switch v.Action {
		case "heading":
			if hasHeading || !required(v.Label, 512) || v.Parent != "" || v.Value != "" || d.Target != "new" && !strings.Contains(question, v.Label) {
				return nil, errClarify
			}
			hasHeading = true
		case "node", "note", "text", "group":
			if !required(v.Label, 512) {
				return nil, errProposal
			}
			if v.Action != "node" {
				continue
			}
			// A name repeated in a role or exchange is still one identity.
			names := 0
			for i, r := range refs {
				if r.Kind == "field" && r.Part == "name" && parts[i] == v.Label {
					names++
				}
			}
			if names > 1 {
				return nil, errClarify
			}
			if names == 0 && !strings.Contains(question, v.Label) {
				n := 0
				for _, part := range parts {
					if strings.Contains(part, v.Label) {
						n++
					}
				}
				if n != 1 {
					return nil, errClarify
				}
			}
		case "left", "right", "rename", "line":
			if !required(v.Label, 512) {
				return nil, errProposal
			}
		case "remove", "removeLine":
			if d.Target == "new" || v.Action == "remove" && (!required(v.Label, 512) || !strings.Contains(question, v.Label)) {
				return nil, errClarify
			}
		default:
			return nil, errProposal
		}
	}
	if d.Target == "new" && !hasHeading {
		return nil, errClarify
	}
	return &d, nil
}

// Only the host writes this envelope. An old pending proposal without a
// checked origin cannot become a new approved fact after an upgrade.
type storedDrawing struct {
	Drawing
	Checked bool `json:"checked"`
}

// Validate against this turn's authorized raw fragments. A role supports
// membership, never a reporting line between people sharing an employer.
func (s *Service) checkDrawing(d *Drawing, q ChatRequest, parts []string) error {
	if len(q.Sources) != len(parts) {
		return access.ErrRestricted
	}
	names := map[string]access.Ref{}
	for i, r := range q.Sources {
		if r.Kind == "field" && r.Part == "name" {
			name := parts[i]
			if old, ok := names[name]; ok && old != r {
				names[name] = access.Ref{}
			} else {
				names[name] = r
			}
		}
	}
	if d.Target == "new" && len(q.Sources) == 0 && len(q.Memory) == 0 && q.LookupOf == "" {
		return nil
	}
	quoted := func(label string) bool { return strings.Contains(q.Question, label) || slices.Contains(parts, label) }
	// Allow a generated title about one entity, but not an invented
	// relationship between two named endpoints disguised as a heading.
	caption := func(text string) bool {
		if quoted(text) {
			return true
		}
		seen := false
		for name := range names {
			if strings.Contains(text, name) {
				if seen {
					return false
				}
				seen = true
			}
		}
		return true
	}
	if !caption(d.Title) {
		return errClarify
	}
	type link struct {
		from, to   access.Ref
		membership bool
	}
	needed := map[link]bool{}
	for _, v := range d.Changes {
		switch v.Action {
		case "heading":
			if !caption(v.Label) {
				return errClarify
			}
		case "note", "text":
			if !quoted(v.Label) {
				return errClarify
			}
		case "rename":
			if len(names) > 0 || !quoted(v.Value) {
				return errClarify
			}
		case "group", "node":
			if len(names) > 0 && names[v.Label].ID == "" {
				return errClarify
			}
		case "line":
			// A manual connector on an ordinary drawing uses the two user-supplied
			// labels. A fact lookup may only connect the endpoints of a returned edge.
			if len(names) == 0 && q.LookupOf == "" && v.Value != "" && strings.Contains(q.Question, v.Label) && strings.Contains(q.Question, v.Value) {
				continue
			}
			needed[link{names[v.Label], names[v.Value], false}] = true
		}
		if v.Parent != "" {
			needed[link{names[v.Label], names[v.Parent], true}] = true
		}
	}
	if len(needed) == 0 {
		return nil
	}
	return s.readRecall(func(read *recallRead) error {
		field := adapters()["field"]
		for _, r := range q.Sources {
			switch {
			case r.Kind == "relation":
				ends, e := relationNames(read.tx, r)
				if e != nil {
					return e
				}
				delete(needed, link{ends[0], ends[1], false})
			case r.Kind == "field" && strings.HasPrefix(r.Part, "affiliation/"):
				n, e := field(s.ctx, read.tx, r)
				if e != nil {
					return e
				}
				if n.Load == nil || len(n.Sources) < 2 {
					return access.ErrRestricted
				}
				person, org := n.Sources[0], n.Sources[1]
				delete(needed, link{person, org, true})
				if len(n.Sources) == 3 {
					team := n.Sources[2]
					delete(needed, link{person, team, true})
					delete(needed, link{team, org, true})
				}
			}
		}
		if len(needed) > 0 {
			return errClarify
		}
		return nil
	})
}

// ChatDrawingTx is called in both preview and commit transactions. The
// caller cannot supply a drawing, an actor, a channel or its source list.
func ChatDrawingTx(ctx context.Context, db *store.DB, tx *sql.Tx, task string) (Drawing, string, []access.Ref, error) {
	var session, channel, version, raw, body string
	var refs []access.Ref
	var saved storedDrawing
	var accepted bool
	e := tx.QueryRow(`SELECT r.session,r.channel,r.version,r.sources,v.drawing,EXISTS(SELECT 1 FROM agent_chat_board b WHERE b.task=r.task)
 FROM agent_chat_receipt r JOIN agent_chat_review v ON v.task=r.task
 JOIN agent_chat_session s ON r.session=s.id
 WHERE r.task=? AND r.state='completed' AND r.batch IS NULL AND v.outcome='canvas'`, task).Scan(&session, &channel, &version, &raw, &body, &accepted)
	opts, has, key, err := modelconfig.TargetTx(tx)
	if e != nil || err != nil || !has || channelID(opts, key) != channel || json.Unmarshal([]byte(raw), &refs) != nil || json.Unmarshal([]byte(body), &saved) != nil || (!saved.Checked && !accepted && len(refs) > 0) {
		return Drawing{}, "", nil, access.ErrRestricted
	}
	owner := access.New(db, adapters(), access.Channel{ID: channel})
	decisions, err := owner.Decisions().PrivateDecisionsTx(ctx, tx, version, channel, refs, func(access.Ref) bool { return false })
	if err != nil {
		return Drawing{}, "", nil, access.ErrRestricted
	}
	for _, decision := range decisions {
		if !decision.Allowed {
			return Drawing{}, "", nil, access.ErrRestricted
		}
	}
	if err = New(ctx, db).checkMemoryTx(tx, task, owner); err != nil {
		return Drawing{}, "", nil, err
	}
	return saved.Drawing, session, refs, nil
}

// CheckChatBoardTx preserves the combined source restrictions of prior
// accepted drawings, even after their transient chat history was cleared.
func CheckChatBoardTx(ctx context.Context, db *store.DB, tx *sql.Tx, id string, rev int64) error {
	opts, has, key, err := modelconfig.TargetTx(tx)
	if err != nil || !has {
		return access.ErrRestricted
	}
	channel := channelID(opts, key)
	gate := access.New(db, adapters(), access.Channel{ID: channel}).Decisions()
	board := access.Ref{Kind: "canvas", ID: id, Revision: rev}
	if _, err = gate.AuthorizeTx(ctx, tx, access.Request{Action: access.Write}, []access.Ref{board}); err != nil {
		return err
	}
	// Missing context after history cleanup cannot prove that no forgotten
	// memory contributed. Keep the native board, but refuse agent reuse.
	rows, err := tx.QueryContext(ctx, `SELECT b.task,r.channel,r.sources,c.ids
 FROM agent_chat_board b LEFT JOIN agent_chat_receipt r ON r.task=b.task
 LEFT JOIN agent_context c ON c.task=b.task WHERE b.board=?`, id)
	if err != nil {
		return err
	}
	type origin struct {
		task               string
		channel, refs, ids sql.NullString
	}
	origins, err := collect(rows, func(row *sql.Rows) (o origin, err error) {
		err = row.Scan(&o.task, &o.channel, &o.refs, &o.ids)
		return
	})
	if err != nil {
		return err
	}
	visible := New(ctx, db).historyVisibility(tx, nil, nil)
	for _, o := range origins {
		if !o.ids.Valid || !o.refs.Valid {
			return access.ErrRestricted
		}
		ok, err := visible(o.task, o.channel, o.refs, o.ids)
		if err != nil {
			return err
		}
		if !ok {
			return access.ErrRestricted
		}
	}
	return nil
}
