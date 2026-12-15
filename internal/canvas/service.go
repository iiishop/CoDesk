package canvas

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Service struct {
	chat *chatTicket
	liveState
	db       *store.DB
	root     string
	ctx      context.Context
	mu       sync.Mutex
	uploadID string
	total    int
	data     []byte
}

func New(ctx context.Context, db *store.DB, root string) (*Service, error) {
	s := &Service{db: db, root: filepath.Join(root, "canvas"), ctx: ctx}
	err := s.transaction(s.reconcile)
	if err != nil {
		s.db = nil
	}
	return s, err
}

func (s *Service) transaction(run func(*sql.Tx) error) (err error) {
	if s.db == nil {
		return errors.New("canvas storage unavailable")
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	if err = run(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Service) List() (out []Summary, err error) {
	out = []Summary{}
	err = s.transaction(func(tx *sql.Tx) (result error) {
		rows, e := tx.Query("SELECT id,title,revision FROM canvas ORDER BY rowid DESC")
		if e != nil {
			return e
		}
		defer func() { result = errors.Join(result, rows.Close()) }()
		for rows.Next() {
			var c Summary
			if e = rows.Scan(&c.ID, &c.Title, &c.Revision); e != nil {
				return e
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return
}

type scene map[string]Element

func load(tx *sql.Tx, id string) (out scene, err error) {
	rows, err := tx.Query("SELECT body FROM canvas_element WHERE canvas_id=? ORDER BY id", id)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	out = scene{}
	for rows.Next() {
		var data []byte
		var e Element
		if err = rows.Scan(&data); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(data, &e); err != nil {
			return nil, err
		}
		out[e.ID] = e
	}
	return out, rows.Err()
}

func (s *Service) Get(id string) (b Board, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		if err := tx.QueryRow(`SELECT id,title,revision,cursor>0,EXISTS(SELECT 1 FROM canvas_history WHERE canvas_id=canvas.id AND step>cursor) FROM canvas WHERE id=?`, id).Scan(&b.Canvas.ID, &b.Canvas.Title, &b.Canvas.Revision, &b.CanUndo, &b.CanRedo); err != nil {
			return err
		}
		all, err := load(tx, id)
		if err != nil {
			return err
		}
		b.Elements = []Element{}
		for _, e := range all {
			if err := inspect(tx, &e); err != nil {
				return err
			}
			b.Elements = append(b.Elements, e)
		}
		slices.SortFunc(b.Elements, func(a, b Element) int {
			if a.Z == b.Z {
				return strings.Compare(a.ID, b.ID)
			}
			return a.Z - b.Z
		})
		return nil
	})
	return
}

var key = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func (s *Service) Apply(c Command) (revision int64, err error) {
	return s.apply(c, nil, nil)
}

func (s *Service) apply(c Command, identity any, guard func(*sql.Tx, *Command) error) (revision int64, err error) {
	if !key.MatchString(c.CanvasID) || !key.MatchString(c.OpID) || c.BaseRevision < 0 || len(c.Put)+len(c.Remove) > 5000 {
		return 0, invalid
	}
	if identity == nil {
		identity = c
	}
	payload, err := json.Marshal(identity)
	if err != nil || len(payload) > 16<<20 {
		return 0, invalid
	}
	fingerprint := digest(payload)
	err = s.transaction(func(tx *sql.Tx) error {
		var saved string
		err := tx.QueryRow("SELECT digest,revision FROM canvas_op WHERE id=?", c.OpID).Scan(&saved, &revision)
		if err == nil {
			if saved != fingerprint {
				return errors.New("operation_id_reused")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if guard != nil {
			if err = guard(tx, &c); err != nil {
				return err
			}
		} else {
			for _, e := range c.Put {
				// Moving protected elements is allowed. Only the host can
				// introduce or restore a source-bound native element ID.
				if e.Anchor != nil || strings.HasPrefix(e.ID, proposalPrefix) || strings.HasPrefix(e.ID, workspace.FactElementPrefix) || e.Kind == "widget" {
					var data []byte
					if err = tx.QueryRow("SELECT body FROM canvas_element WHERE canvas_id=? AND id=?", c.CanvasID, e.ID).Scan(&data); err != nil {
						return err
					}
					var before Element
					if err = json.Unmarshal(data, &before); err != nil {
						return err
					}
					if before.WidgetRev != e.WidgetRev || e.Anchor != nil && (before.Anchor == nil || *e.Anchor != *before.Anchor) {
						return invalid
					}
				}
			}
		}
		revision = c.BaseRevision + 1
		if err = mutate(tx, c); err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO canvas_op VALUES(?,?,?,?)", c.OpID, fingerprint, c.CanvasID, revision)
		return err
	})
	if err != nil {
		return 0, err
	}
	s.db.Changed()
	return revision, nil
}

func mutate(tx *sql.Tx, c Command) error {
	id := c.CanvasID
	titled := c.Action == "create" || c.Action == "rename" || c.Action == "edit" && c.Title != ""
	if titled && !text(c.Title, 512) || !titled && c.Title != "" {
		return invalid
	}
	change := c.Action == "edit" || c.Action == "refresh" || c.Action == "freeze"
	if c.Action != "create" && change != (len(c.Put)+len(c.Remove) > 0) {
		return invalid
	}
	if c.Action == "create" {
		if c.BaseRevision != 0 || len(c.Remove) > 0 {
			return invalid
		}
		var used bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM canvas_op WHERE canvas_id=?)", id).Scan(&used); err != nil {
			return err
		}
		if used {
			return workspace.ErrConflict
		}
		_, err := tx.Exec("INSERT INTO canvas VALUES(?,?,1,0)", id, strings.TrimSpace(c.Title))
		if err != nil || len(c.Put) == 0 {
			return err
		}
		c.Action, c.Title = "edit", ""
		cursor, err := step(tx, c, 0, nil)
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE canvas SET cursor=? WHERE id=?", cursor, id)
		return err
	}
	var cursor int
	var title string
	var rev int64
	if err := tx.QueryRow("SELECT title,revision,cursor FROM canvas WHERE id=?", id).Scan(&title, &rev, &cursor); err != nil {
		return err
	}
	if rev != c.BaseRevision {
		return workspace.ErrConflict
	}
	switch c.Action {
	case "delete":
		_, err := tx.Exec("DELETE FROM canvas WHERE id=?", id)
		return err
	case "rename":
		title = strings.TrimSpace(c.Title)
	case "edit", "refresh", "freeze", "undo", "redo":
		next, err := step(tx, c, cursor, &title)
		if err != nil {
			return err
		}
		cursor = next
	default:
		return invalid
	}
	_, err := tx.Exec("UPDATE canvas SET revision=revision+1,cursor=?,title=? WHERE id=?", cursor, title, id)
	return err
}

type patch struct {
	Put    []Element
	Remove []string
	Title  string `json:",omitempty"`
}

func step(tx *sql.Tx, c Command, cursor int, title *string) (int, error) {
	id := c.CanvasID
	n, next := cursor+1, cursor+1
	p := patch{c.Put, c.Remove, strings.TrimSpace(c.Title)}
	replay := c.Action == "undo" || c.Action == "redo"
	if replay {
		if c.Action == "undo" {
			n, next = cursor, cursor-1
		}
		var raw []byte
		if err := tx.QueryRow("SELECT patch FROM canvas_history WHERE canvas_id=? AND step=?", id, n).Scan(&raw); err != nil {
			return 0, err
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return 0, err
		}
	}
	all, err := load(tx, id)
	if err != nil {
		return 0, err
	}
	inverse, err := p.swap(tx, all, c.Action, replay)
	if err != nil {
		return 0, err
	}
	if p.Title != "" {
		if title == nil || !text(p.Title, 512) {
			return 0, invalid
		}
		inverse.Title, *title = *title, p.Title
	}
	// A new edit cuts the future. Replay only replaces the traversed step.
	last := n
	if !replay {
		last = 1 << 53
	}
	for _, table := range []string{"canvas_history", "asset_ref"} {
		if _, err = tx.Exec("DELETE FROM "+table+" WHERE canvas_id=? AND step BETWEEN ? AND ?", id, n, last); err != nil {
			return 0, err
		}
	}
	raw, err := json.Marshal(inverse)
	if err != nil {
		return 0, err
	}
	if _, err = tx.Exec("INSERT INTO canvas_history VALUES(?,?,?)", id, n, string(raw)); err != nil {
		return 0, err
	}
	for _, e := range inverse.Put {
		if err = hold(tx, id, n, e); err != nil {
			return 0, err
		}
	}
	for _, eid := range p.Remove {
		if _, err = tx.Exec("DELETE FROM canvas_element WHERE canvas_id=? AND id=?", id, eid); err != nil {
			return 0, err
		}
		if _, err = tx.Exec("DELETE FROM asset_ref WHERE canvas_id=? AND step=0 AND element_id=?", id, eid); err != nil {
			return 0, err
		}
	}
	for _, e := range p.Put {
		if e.Frame != nil && e.Hash != "" {
			if _, err = tx.Exec("UPDATE asset SET snapshot_only=1 WHERE hash=?", e.Hash); err != nil {
				return 0, err
			}
		}
		data, err := json.Marshal(e)
		if err != nil {
			return 0, err
		}
		if _, err = tx.Exec("INSERT OR REPLACE INTO canvas_element VALUES(?,?,?)", id, e.ID, string(data)); err != nil {
			return 0, err
		}
		if _, err = tx.Exec("DELETE FROM asset_ref WHERE canvas_id=? AND step=0 AND element_id=?", id, e.ID); err != nil {
			return 0, err
		}
		if err = hold(tx, id, 0, e); err != nil {
			return 0, err
		}
	}
	return next, nil
}

func hold(tx *sql.Tx, id string, n int, e Element) error {
	if e.Hash == "" {
		return nil
	}
	_, err := tx.Exec("INSERT INTO asset_ref VALUES(?,?,?,?)", id, n, e.ID, e.Hash)
	return err
}

func (p patch) swap(tx *sql.Tx, all scene, action string, replay bool) (patch, error) {
	var inv patch
	if (action == "refresh" || action == "freeze") && (len(p.Put) != 1 || len(p.Remove) != 0) {
		return inv, invalid
	}
	seen := map[string]bool{}
	for _, id := range p.Remove {
		e, ok := all[id]
		if !ok {
			return inv, invalid
		}
		inv.Put = append(inv.Put, e)
		delete(all, id)
		seen[id] = true
	}
	for _, e := range p.Put {
		if seen[e.ID] {
			return inv, invalid
		}
		seen[e.ID] = true
		old, ok := all[e.ID]
		if !replay {
			if err := validate(tx, action, old, e); err != nil {
				return inv, err
			}
		}
		if ok {
			inv.Put = append(inv.Put, old)
		} else {
			inv.Remove = append(inv.Remove, e.ID)
		}
		all[e.ID] = e
	}
	return inv, all.check()
}
