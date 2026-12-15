package canvas

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/workspace"
)

// ChatRecovery is a read-only view. Revision is the board head; the
// immutable commit revision is never a precondition for a later write.
type ChatRecovery struct {
	CanvasID          string   `json:"canvasId"`
	CommittedRevision int64    `json:"committedRevision"`
	Revision          int64    `json:"revision"`
	State             string   `json:"state"`
	FocusIDs          []string `json:"focusIds"`
}

// ChatCanvasReceipt returns nil when no commit is recorded. It neither
// creates nor consumes an approval. Inaccessible receipts return no metadata.
func (s *Service) ChatCanvasReceipt(task string) (*ChatRecovery, error) {
	var result *ChatRecovery
	err := s.transaction(func(tx *sql.Tx) error {
		var err error
		result, err = s.chatReceipt(tx, task)
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) chatReceipt(tx *sql.Tx, task string) (*ChatRecovery, error) {
	var r ChatRecovery
	var cursor int
	err := tx.QueryRow(`SELECT b.board,b.revision,coalesce(c.revision,0),coalesce(c.cursor,0)
 FROM agent_chat_board b LEFT JOIN canvas_op o ON o.id=? AND o.canvas_id=b.board AND o.revision=b.revision
 LEFT JOIN canvas c ON c.id=o.canvas_id WHERE b.task=?`, "chat_"+digest([]byte(task)), task).Scan(&r.CanvasID, &r.CommittedRevision, &r.Revision, &cursor)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if r.CommittedRevision < 1 || r.Revision < r.CommittedRevision {
		return nil, access.ErrRestricted
	}
	if err = s.checkBoard(tx, r.CanvasID, r.Revision); err != nil {
		return nil, err
	}
	if _, _, _, err = workspace.ChatDrawingTx(s.ctx, s.db, tx, task, r.CanvasID); err != nil {
		return nil, err
	}
	r.State = "committed"
	if r.Revision > r.CommittedRevision {
		err = checkChatReplay(tx, r.CanvasID, r.CommittedRevision, r.Revision)
		if errors.Is(err, workspace.ErrConflict) {
			r.State = "changed"
			r.FocusIDs = []string{}
			return &r, nil
		}
		if err != nil {
			return nil, err
		}
		if (r.Revision-r.CommittedRevision)%2 == 1 {
			r.State = "undone"
			cursor++
		}
	}
	r.FocusIDs, err = chatStepFocus(tx, r.CanvasID, cursor)
	if err != nil {
		return nil, err
	}
	return &r, nil
}

// ChatCanvasFocus never projects a cached historical scene.
func (s *Service) ChatCanvasFocus(task, canvasID string, revision int64) ([]string, error) {
	r, err := s.ChatCanvasReceipt(task)
	if err != nil {
		return nil, err
	}
	if r == nil || r.CanvasID != canvasID || r.Revision != revision || r.State == "changed" {
		return nil, workspace.ErrConflict
	}
	return r.FocusIDs, nil
}

func chatStepFocus(tx *sql.Tx, canvasID string, cursor int) ([]string, error) {
	ids := []string{}
	var err error
	// The traversed step stores the inverse of the last mutation. Its Put
	// entries retain the endpoints even when the line itself was removed.
	var raw []byte
	if err = tx.QueryRow("SELECT patch FROM canvas_history WHERE canvas_id=? AND step=?", canvasID, cursor).Scan(&raw); err != nil {
		return nil, err
	}
	var inverse patch
	if err = json.Unmarshal(raw, &inverse); err != nil {
		return nil, err
	}
	all, err := load(tx, canvasID)
	if err != nil {
		return nil, err
	}
	candidates := slices.Clone(inverse.Remove)
	for _, old := range inverse.Put {
		candidates = append(candidates, old.ID)
		if old.Edge != nil {
			candidates = append(candidates, old.Edge.From.NodeID, old.Edge.To.NodeID)
		}
	}
	for _, id := range candidates {
		if e, ok := all[id]; ok && e.Edge != nil {
			candidates = append(candidates, e.Edge.From.NodeID, e.Edge.To.NodeID)
		}
	}
	seen := map[string]bool{}
	for _, id := range candidates {
		e, ok := all[id]
		if !ok || seen[id] {
			continue
		}
		if err = inspect(tx, &e); err != nil {
			return nil, err
		}
		if e.Hidden || e.Stale || e.Missing {
			return nil, workspace.ErrConflict
		}
		ids = append(ids, id)
		seen[id] = true
	}
	slices.Sort(ids)
	return ids, nil
}

// Only successive undo/redo of this very step can extend a chat receipt.
// A rename, replacement or traversal of another step invalidates it.
func checkChatReplay(tx *sql.Tx, id string, start, revision int64) (err error) {
	rows, err := tx.Query("SELECT id,digest,revision FROM canvas_op WHERE canvas_id=? AND revision>? ORDER BY revision", id, start)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	next := start + 1
	for rows.Next() {
		var op, saved string
		var rev int64
		if err = rows.Scan(&op, &saved, &rev); err != nil {
			return err
		}
		action := "undo"
		if (next-start)%2 == 0 {
			action = "redo"
		}
		body, e := json.Marshal(Command{OpID: op, CanvasID: id, BaseRevision: next - 1, Action: action})
		if e != nil {
			return e
		}
		if rev != next || digest(body) != saved {
			return workspace.ErrConflict
		}
		next++
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if next != revision+1 {
		return workspace.ErrConflict
	}
	return nil
}
