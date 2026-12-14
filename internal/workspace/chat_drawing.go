package workspace

import (
	"context"
	"database/sql"
	"encoding/json"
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

const drawingPolicy = `For an explicit canvas request, use codesk_stage once with {"item":{"canvas":{"target":"new","title":"...","changes":[{"action":"heading","label":"Overview"},{"action":"node","label":"..."},{"action":"line","label":"from label","value":"to label"}]}}}. Target is new, last (only explicit follow-up), or a named board title. Use exact names from authorized sources. Actions node, group, note, text add a label with optional parent group name. left/right move a named element. rename changes label to value. remove deletes a named element. removeLine deletes the last added line. The title field names a NEW board only. Always create exactly one heading as separate native text for a new board. To change the title inside a drawing, use {"action":"heading","label":"exact new wording"} on an existing target, never title or rename. Board renaming is a separate management action. Ask for clarification if ambiguous. Never invent records or imply a commit. Do not stage unrelated records.`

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

// ChatDrawingTx is called in both preview and commit transactions. The
// caller cannot supply a drawing, an actor, a channel or its source list.
func ChatDrawingTx(ctx context.Context, db *store.DB, tx *sql.Tx, task string) (Drawing, string, []access.Ref, error) {
	var session, channel, version, raw, body string
	var refs []access.Ref
	var d Drawing
	e := tx.QueryRow(`SELECT r.session,r.channel,r.version,r.sources,v.drawing
 FROM agent_chat_receipt r JOIN agent_chat_review v ON v.task=r.task
 JOIN agent_chat_session s ON r.session=s.id
 WHERE r.task=? AND r.state='completed' AND r.batch IS NULL AND v.outcome='canvas'`, task).Scan(&session, &channel, &version, &raw, &body)
	opts, has, key, err := modelconfig.TargetTx(tx)
	if e != nil || err != nil || !has || channelID(opts, key) != channel || json.Unmarshal([]byte(raw), &refs) != nil || json.Unmarshal([]byte(body), &d) != nil {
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
	return d, session, refs, nil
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
