package workitem

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Draft struct {
	Ref        workspace.Ref   `json:"ref"`
	Title      string          `json:"title"`
	Goal       string          `json:"goal"`
	Acceptance string          `json:"acceptance"`
	Status     string          `json:"status"`
	Priority   string          `json:"priority"`
	OwnerID    string          `json:"ownerId"`
	BlockedBy  []workspace.Ref `json:"blockedBy"`
}
type Item struct {
	Draft
	Blocks        []workspace.Ref `json:"blocks"`
	CreatedAt     string          `json:"createdAt"`
	UpdatedAt     string          `json:"updatedAt"`
	ExternalPhase string          `json:"externalPhase"`
	ProviderID    string          `json:"providerId"`
}
type Service struct {
	ctx context.Context
	db  *store.DB
}

func New(ctx context.Context, db *store.DB) *Service { return &Service{ctx, db} }

const projection = `SELECT w.id,w.revision,title,goal,acceptance,status,priority,coalesce(owner_id,''),created_at,updated_at,
 coalesce(e.phase,''),coalesce(e.external_provider,''),
 (SELECT json_group_array(json_object('kind','work_item','id',b.id,'revision',b.revision)) FROM blocked_by d JOIN work_item b ON b.id=d.blocker WHERE d.item=w.id),
 (SELECT json_group_array(json_object('kind','work_item','id',b.id,'revision',b.revision)) FROM blocked_by d JOIN work_item b ON b.id=d.item WHERE d.blocker=w.id)
 FROM work_item w LEFT JOIN external_execution e ON w.id=e.item WHERE deleted=0`

func read(row interface{ Scan(...any) error }) (x Item, err error) {
	var from, to string
	x.Ref.Kind = "work_item"
	err = row.Scan(&x.Ref.ID, &x.Ref.Revision, &x.Title, &x.Goal, &x.Acceptance, &x.Status, &x.Priority, &x.OwnerID, &x.CreatedAt, &x.UpdatedAt, &x.ExternalPhase, &x.ProviderID, &from, &to)
	if errors.Is(err, sql.ErrNoRows) {
		err = workspace.ErrNotFound
	}
	if err == nil {
		err = json.Unmarshal([]byte(from), &x.BlockedBy)
	}
	if err == nil {
		err = json.Unmarshal([]byte(to), &x.Blocks)
	}
	return
}
func (s *Service) Get(id string) (Item, error) {
	return read(s.db.QueryRowContext(s.ctx, projection+" AND w.id=?", id))
}
func (s *Service) List() (out []Item, err error) {
	rows, err := s.db.QueryContext(s.ctx, projection+" ORDER BY updated_at DESC,w.id")
	if err != nil {
		return nil, err
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	out = []Item{}
	for rows.Next() {
		x, err := read(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	return out, rows.Err()
}

func (s *Service) Save(d Draft) (out Item, err error) {
	if strings.TrimSpace(d.Title) == "" || len(d.Title) > 512 || len(d.Goal) > 65536 || len(d.Acceptance) > 65536 || strings.ContainsRune(d.Title+d.Goal+d.Acceptance, 0) {
		return out, errors.New("invalid work item text")
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return out, err
	}
	defer func() {
		if e := tx.Rollback(); e != nil && !errors.Is(e, sql.ErrTxDone) {
			err = errors.Join(err, e)
		}
	}()
	out, err = save(tx, d)
	if err != nil {
		return
	}
	if err = tx.Commit(); err == nil {
		s.db.Changed()
	}
	return
}

// Complete preserves all other fields and shares the business write and index update.
// The caller owns the transaction so confirmation and its receipt commit together.
func Complete(tx *sql.Tx, ref workspace.Ref) error {
	item, err := read(tx.QueryRow(projection+" AND w.id=?", ref.ID))
	if err != nil {
		return err
	}
	if item.Ref != ref || item.Status == "done" || item.Status == "cancelled" {
		return workspace.ErrConflict
	}
	item.Status = "done"
	_, err = save(tx, item.Draft)
	return err
}

func save(tx *sql.Tx, d Draft) (out Item, err error) {
	if d.OwnerID != "" {
		var valid bool
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM entity WHERE id=? AND deleted=0)", d.OwnerID).Scan(&valid); err != nil {
			return
		}
		if !valid {
			return out, workspace.ErrNotFound
		}
	}
	id := d.Ref.ID
	var before string
	if id != "" {
		if err = tx.QueryRow("SELECT snapshot FROM work_slots WHERE subject_id=?", id).Scan(&before); errors.Is(err, sql.ErrNoRows) {
			return out, workspace.ErrConflict
		} else if err != nil {
			return
		}
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	if d.Ref == (workspace.Ref{}) {
		id = rand.Text()
		_, err = tx.Exec(`INSERT INTO work_item VALUES (?,1,?,?,?,nullif(?,''),?,?,?,?,0)`, id, d.Title, d.Goal, d.Acceptance, d.OwnerID, d.Status, d.Priority, now, now)
	} else {
		err = tx.QueryRow(`UPDATE work_item SET revision=revision+1,title=?,goal=?,acceptance=?,owner_id=nullif(?,''),status=?,priority=?,updated_at=?
WHERE id=? AND revision=? AND deleted=0 AND ?='work_item' RETURNING id`, d.Title, d.Goal, d.Acceptance, d.OwnerID, d.Status, d.Priority, now, id, d.Ref.Revision, d.Ref.Kind).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return out, workspace.ErrConflict
		}
	}
	if err != nil {
		return
	}
	if _, err = tx.Exec("DELETE FROM blocked_by WHERE item=?", id); err != nil {
		return
	}
	for _, b := range d.BlockedBy {
		var ok bool
		err = tx.QueryRow(`WITH RECURSIVE chain(id) AS (VALUES(?) UNION SELECT blocker FROM blocked_by JOIN chain ON item=chain.id)
 SELECT EXISTS(SELECT 1 FROM work_item WHERE id=? AND revision=? AND deleted=0 AND ?='work_item')
 AND NOT EXISTS(SELECT 1 FROM chain WHERE id=?)`, b.ID, b.ID, b.Revision, b.Kind, id).Scan(&ok)
		if err != nil {
			return
		}
		if !ok {
			return out, errors.Join(workspace.ErrConflict, errors.New("invalid dependency or cycle"))
		}
		if _, err = tx.Exec("INSERT INTO blocked_by VALUES (?,?)", id, b.ID); err != nil {
			return
		}
	}
	if err = store.RefreshPairs(tx, "work_item", id); err != nil {
		return
	}
	if _, err = tx.Exec("DELETE FROM business_fts WHERE kind='work_item' AND id=?", id); err != nil {
		return
	}
	if _, err = tx.Exec("INSERT INTO business_fts SELECT kind,id,title,body FROM search_projection WHERE kind='work_item' AND id=?", id); err != nil {
		return
	}
	out, err = read(tx.QueryRow(projection+" AND w.id=?", id))
	if err != nil {
		return
	}
	if _, err = tx.Exec(`INSERT INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM work_slots WHERE subject_id=? AND snapshot<>?`, id, before); err != nil {
		return
	}
	return out, nil
}
