package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

var (
	ErrConflict = errors.New("revision_conflict: refresh the object and try again")
	ErrNotFound = errors.New("object_not_found")
)

const timestamp = "2006-01-02T15:04:05.000000000Z"

type Ref struct {
	Kind     string `json:"kind"`
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type Service struct {
	vectorMu       sync.Mutex
	vectors        vectorCache
	archive        sync.Mutex
	ctx            context.Context
	db             *store.DB
	reminderChange func()
}

func New(ctx context.Context, db *store.DB) *Service { return &Service{ctx: ctx, db: db} }

// OnReminderChange is installed once before the desktop starts.
func OnReminderChange(s *Service, signal func()) { s.reminderChange = signal }
func (s *Service) signalReminder() {
	if s.reminderChange != nil {
		s.reminderChange()
	}
}
func now() string { return time.Now().UTC().Format(timestamp) }

func date(raw string, fallback string) (string, error) {
	if raw == "" {
		return fallback, nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return "", errors.New("expected RFC3339 timestamp")
	}
	return t.UTC().Format(timestamp), nil
}

func (s *Service) transaction(run func(*sql.Tx) error) error {
	return s.transactionContext(s.ctx, run)
}
func (s *Service) transactionContext(ctx context.Context, run func(*sql.Tx) error) (err error) {
	if s.db == nil {
		return errors.New("workspace storage is unavailable")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	if err := run(tx); err != nil {
		return err
	}
	if err = tx.Commit(); err == nil {
		s.db.Changed()
	}
	return err
}

func table(kind string) (string, error) {
	switch kind {
	case "entity", "exchange", "document", "commitment", "claim", "work_item":
		return kind, nil
	default:
		return "", errors.New("unsupported object kind")
	}
}

func (s *Service) check(tx *sql.Tx, ref Ref) error {
	t, err := table(ref.Kind)
	if err != nil {
		return err
	}
	var revision int64
	err = tx.QueryRowContext(s.ctx, "SELECT revision FROM "+t+" WHERE id=? AND deleted=0", ref.ID).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if revision != ref.Revision {
		return ErrConflict
	}
	return nil
}

func (s *Service) next(tx *sql.Tx, ref Ref, kind string) (Ref, error) {
	if ref.ID == "" && ref.Revision == 0 && (ref.Kind == "" || ref.Kind == kind) {
		return Ref{Kind: kind, ID: rand.Text(), Revision: 1}, nil
	}
	if ref.Kind != kind || ref.ID == "" {
		return Ref{}, errors.New("invalid object reference")
	}
	if err := s.check(tx, ref); err != nil {
		return Ref{}, err
	}
	ref.Revision++
	return ref, nil
}

func (s *Service) DeleteObject(ref Ref) error {
	defer s.signalReminder()
	return s.transaction(func(tx *sql.Tx) error {
		if err := s.check(tx, ref); err != nil {
			return err
		}
		t, err := table(ref.Kind)
		if err != nil {
			return err
		}
		if ref.Kind == "entity" {
			var used bool
			err := tx.QueryRowContext(s.ctx, `SELECT EXISTS(
                SELECT 1 FROM entity WHERE deleted=0 AND (redirect_to=?1 OR organization_id=?1 OR (id=?1 AND redirect_to IS NOT NULL))
                UNION ALL SELECT 1 FROM active_organization_relation WHERE source_id=?1 OR target_id=?1
                UNION ALL SELECT 1 FROM entity_affiliation a JOIN entity e ON e.id=a.entity_id
                    WHERE (a.organization_id=?1 OR a.department_id=?1) AND e.deleted=0 AND e.redirect_to IS NULL
				UNION ALL SELECT 1 FROM exchange_participant p JOIN exchange e ON e.id=p.exchange_id WHERE p.entity_id=?1 AND e.deleted=0
				UNION ALL SELECT 1 FROM claim WHERE deleted=0 AND (subject_id=?1 OR object_id=?1 OR project_id=?1)
				UNION ALL SELECT 1 FROM commitment WHERE deleted=0 AND (promisor_id=?1 OR promisee_id=?1))`, ref.ID).Scan(&used)
			if err != nil {
				return err
			}
			if used {
				return errors.New("entity is referenced by workspace records")
			}
		}
		if _, err := tx.ExecContext(s.ctx, "UPDATE "+t+" SET deleted=1,revision=revision+1 WHERE id=?", ref.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(s.ctx, "DELETE FROM object_link WHERE (source_kind=? AND source_id=?) OR (target_kind=? AND target_id=?)", ref.Kind, ref.ID, ref.Kind, ref.ID); err != nil {
			return err
		}
		if err := s.refreshIndex(tx, ref); err != nil {
			return err
		}
		if ref.Kind == "document" {
			return reconcileEmbeddingState(s.ctx, tx)
		}
		return nil
	})
}

func required(text string, max int) bool { return strings.TrimSpace(text) != "" && len(text) <= max }

func collect[T any](rows *sql.Rows, scan func(*sql.Rows) (T, error)) (items []T, err error) {
	defer func() {
		if closeErr := rows.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	items = make([]T, 0)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
