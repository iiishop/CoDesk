package workspace

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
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

var drawingRequest = regexp.MustCompile(`(?:画布|那张图|这张图|刚才.*(?:图|线|节点))`)
var drawingVerb = regexp.MustCompile(`描述|绘制|画布(?:上|里|中)?\s*画|画出|新建|创建|添加|加一|移到|移至|移动|改成|改为|删掉|删除|追加|画一|整理|生成`)

var drawingProhibition = regexp.MustCompile(`(?:^|请|[，。 ])(?:别|勿|禁止|暂停)|别画|勿画`)

func DrawingRequested(q string) bool {
	return !inquiry.MatchString(q) && drawingRequest.MatchString(q) && drawingVerb.MatchString(q) && !strings.ContainsAny(q, "？?") && !uncertain.MatchString(q) && !strings.Contains(q, "不要") && !drawingProhibition.MatchString(q)
}

func parseDrawing(raw []byte, question string, parts []string) (*Drawing, error) {
	var req struct {
		Item struct {
			Canvas Drawing `json:"canvas"`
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
	followUp := strings.Contains(question, "刚才") || strings.Contains(question, "这张") || strings.Contains(question, "那张")
	if d.Target == "last" && !followUp || d.Target == "new" && followUp {
		return nil, errClarify
	}
	headingRequired := d.Target == "new" || strings.Contains(question, "标题")
	if d.Target != "new" && (strings.Contains(question, "画布名") || strings.Contains(question, "板名") || strings.Contains(question, "画布标题")) {
		return nil, errClarify
	}
	hasHeading := false
	for _, v := range d.Changes {
		if len(v.Label) > 512 || len(v.Value) > 512 || len(v.Parent) > 512 || internalText.MatchString(v.Label+v.Value) {
			return nil, errProposal
		}
		switch v.Action {
		case "heading":
			if !headingRequired || hasHeading || !required(v.Label, 512) || v.Parent != "" || v.Value != "" || d.Target != "new" && !strings.Contains(question, v.Label) {
				return nil, errClarify
			}
			hasHeading = true
		case "node", "note", "text", "group":
			if !required(v.Label, 512) {
				return nil, errProposal
			}
			if v.Action == "node" && !strings.Contains(question, v.Label) {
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
			if !strings.Contains(question, "删") || d.Target == "new" || v.Action == "remove" && (!required(v.Label, 512) || !strings.Contains(question, v.Label)) {
				return nil, errClarify
			}
		default:
			return nil, errProposal
		}
	}
	if headingRequired && !hasHeading {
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
	current, err := owner.Decisions().AuthorizeTx(ctx, tx, access.Request{Action: access.Private, Channel: channel}, refs)
	if err != nil || current != version {
		return Drawing{}, "", nil, access.ErrRestricted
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
	rows, err := tx.QueryContext(ctx, `SELECT r.sources FROM agent_chat_board b JOIN agent_chat_receipt r ON r.task=b.task WHERE b.board=?`, id)
	if err != nil {
		return err
	}
	sets, err := collect(rows, func(rows *sql.Rows) ([]access.Ref, error) {
		var raw string
		if e := rows.Scan(&raw); e != nil {
			return nil, e
		}
		var refs []access.Ref
		e := json.Unmarshal([]byte(raw), &refs)
		return refs, e
	})
	if err != nil {
		return err
	}
	var refs []access.Ref
	for _, set := range sets {
		refs = append(refs, set...)
	}
	_, err = gate.AuthorizeTx(ctx, tx, access.Request{Action: access.Private, Channel: channel}, refs)
	return err
}
