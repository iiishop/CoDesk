package canvas

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/iiishop/CoDesk/internal/workspace"
)

// ChatCanvasFocus resolves a receipt at open time. The original single focus
// remains a compatibility hint only. Never project a cached historical scene.
func (s *Service) ChatCanvasFocus(task, canvasID string, revision int64) ([]string, error) {
	ids := []string{}
	err := s.transaction(func(tx *sql.Tx) error {
		if err := s.checkBoard(tx, canvasID, revision); err != nil {
			return err
		}
		if _, _, _, err := workspace.ChatDrawingTx(s.ctx, s.db, tx, task, canvasID); err != nil {
			return err
		}
		var start int64
		var cursor int
		err := tx.QueryRow(`SELECT b.revision,c.cursor FROM agent_chat_board b
   JOIN canvas c ON c.id=b.board JOIN canvas_op o ON o.canvas_id=b.board AND o.revision=b.revision
   WHERE b.task=? AND b.board=? AND o.id=?`, task, canvasID, "chat_"+digest([]byte(task))).Scan(&start, &cursor)
		if err != nil || start > revision {
			return workspace.ErrConflict
		}
		if revision > start {
			if err = checkChatReplay(tx, canvasID, start, revision); err != nil {
				return err
			}
			if (revision-start)%2 == 1 {
				cursor++
			}
		}
		// The traversed step stores the inverse of the last mutation. Its Put
		// entries retain the endpoints even when the line itself was removed.
		var raw []byte
		if err = tx.QueryRow("SELECT patch FROM canvas_history WHERE canvas_id=? AND step=?", canvasID, cursor).Scan(&raw); err != nil {
			return err
		}
		var inverse patch
		if err = json.Unmarshal(raw, &inverse); err != nil {
			return err
		}
		all, err := load(tx, canvasID)
		if err != nil {
			return err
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
				return err
			}
			if e.Hidden || e.Stale || e.Missing {
				return workspace.ErrConflict
			}
			ids = append(ids, id)
			seen[id] = true
		}
		slices.Sort(ids)
		return nil
	})
	if err != nil {
		return nil, err
	}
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
