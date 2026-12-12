package multica

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	randv2 "math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Dispatch struct {
	Ref         workspace.Ref `json:"ref"`
	Title       string        `json:"title"`
	Description string        `json:"description"`
	Project     string        `json:"project"`
	Assignee    string        `json:"assignee"`
}
type Execution struct {
	OperationID string   `json:"operationId"`
	Request     Dispatch `json:"request"`
	Target      Config   `json:"target"`
	Phase       string   `json:"phase"`
	IssueID     string   `json:"issueId"`
	Identifier  string   `json:"identifier"`
	Snapshot    Snapshot `json:"snapshot"`
	LastSync    string   `json:"lastSync"`
	SyncError   string   `json:"syncError"`
}
type Service struct {
	ctx  context.Context
	db   *store.DB
	mu   sync.Mutex
	next map[string]time.Time
}

func New(ctx context.Context, db *store.DB) *Service {
	return &Service{ctx: ctx, db: db, next: make(map[string]time.Time)}
}

const key = "multica.config"

func (s *Service) Config() (c Config, err error) {
	raw, err := s.db.Get(s.ctx, key)
	if err == nil && raw != "" {
		err = json.Unmarshal([]byte(raw), &c)
	}
	return
}
func (s *Service) Configure(c Config) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !c.valid() && c != (Config{}) {
		return errors.New("invalid_multica_config")
	}
	b, e := json.Marshal(c)
	if e != nil {
		return e
	}
	return s.db.Set(s.ctx, key, string(b))
}
func (s *Service) Prepare(d Dispatch) (Execution, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, e := s.Config()
	if e != nil {
		return Execution{}, e
	}
	if !c.valid() || d.Ref.Kind != "work_item" || strings.TrimSpace(d.Title) == "" || len(d.Title) > 512 || len(d.Description) > 131072 || strings.ContainsRune(d.Title+d.Description, 0) || !uuid.MatchString(d.Project) || (d.Assignee != "" && !uuid.MatchString(d.Assignee)) {
		return Execution{}, errors.New("invalid_dispatch")
	}
	c.Project = d.Project
	a := Execution{OperationID: rand.Text(), Request: d, Target: c, Phase: "pending"}
	raw, e := json.Marshal(a)
	if e != nil {
		return Execution{}, e
	}
	var id string
	e = s.db.QueryRowContext(s.ctx, `INSERT INTO external_execution(item,operation_id,request,phase)
SELECT id,?,?,'pending' FROM work_item WHERE id=? AND revision=? AND deleted=0 AND status<>'cancelled'
ON CONFLICT(item) DO UPDATE SET operation_id=excluded.operation_id,request=excluded.request
WHERE phase='pending' RETURNING operation_id`, a.OperationID, string(raw), d.Ref.ID, d.Ref.Revision).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return Execution{}, workspace.ErrConflict
	}
	return a, e
}

func (s *Service) Get(id string) (Execution, error) {
	return s.load("item", id)
}
func (s *Service) load(column, id string) (a Execution, err error) {
	var req, snapshot, op string
	row := s.db.QueryRowContext(s.ctx, "SELECT request,operation_id,phase,coalesce(external_issue_id,''),identifier,snapshot,last_sync,sync_error FROM external_execution WHERE "+column+"=?", id)
	var b Execution
	if err = row.Scan(&req, &op, &a.Phase, &a.IssueID, &a.Identifier, &snapshot, &a.LastSync, &a.SyncError); err != nil {
		return
	}
	if err = json.Unmarshal([]byte(req), &b); err != nil {
		return
	}
	if op != b.OperationID || !b.Target.valid() {
		return a, errors.New("invalid_dispatch_record")
	}
	a.OperationID, a.Request, a.Target = op, b.Request, b.Target
	err = json.Unmarshal([]byte(snapshot), &a.Snapshot)
	return
}

func (s *Service) Confirm(op string, confirmed bool) (Execution, error) {
	if !confirmed {
		return Execution{}, errors.New("confirmation_required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	a, e := s.load("operation_id", op)
	if e != nil || a.Phase != "pending" {
		return a, e
	}
	c, e := s.Config()
	if e != nil {
		return a, e
	}
	if c.Workspace != a.Target.Workspace || c.Path != a.Target.Path {
		return a, workspace.ErrConflict
	}
	if e = s.Probe(a.Target); e != nil {
		return a, e
	}
	r, e := s.submit(&a)
	if e != nil && a.Phase == "pending" {
		return a, e
	}

	if e != nil {
		return s.failed(a, e)
	}
	return s.bind(a, r)
}
func (s *Service) reserve(a *Execution) error {
	// Commit the fence before starting the process. After this point even a
	// crash before receiving stdout allows only reconciliation, never resend.
	var id string
	e := s.db.QueryRowContext(s.ctx, `UPDATE external_execution SET phase='submission_unknown'
WHERE operation_id=? AND phase='pending' AND item IN
(SELECT id FROM work_item WHERE revision=? AND deleted=0 AND status<>'cancelled') RETURNING item`, a.OperationID, a.Request.Ref.Revision).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return workspace.ErrConflict
	}
	if e != nil {
		return e
	}
	a.Phase = "submission_unknown"
	return nil
}
func (s *Service) bind(a Execution, r remote) (Execution, error) {
	if !a.matches(r) {
		return s.failed(a, invalid)
	}
	e := s.db.QueryRowContext(s.ctx, `UPDATE external_execution SET phase='linked',external_issue_id=?,identifier=?,sync_error=''
WHERE operation_id=? AND phase='submission_unknown' RETURNING phase,external_issue_id,identifier`, r.ID, r.Identifier, a.OperationID).Scan(&a.Phase, &a.IssueID, &a.Identifier)
	a.SyncError = ""
	return a, e
}
func (s *Service) failed(a Execution, cause error) (Execution, error) {
	a.SyncError = cause.Error()
	err := s.db.QueryRowContext(s.ctx, "UPDATE external_execution SET sync_error=? WHERE operation_id=? RETURNING phase", a.SyncError, a.OperationID).Scan(&a.Phase)
	return a, err
}
func (s *Service) Sync(id string) (Execution, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, e := s.Get(id)
	if e != nil {
		return a, e
	}
	if a.Phase == "pending" {
		return a, errors.New("confirmation_required")
	}
	c, e := s.Config()
	if e != nil {
		return a, e
	}
	if c.Workspace != a.Target.Workspace {
		return s.failed(a, errors.New("workspace_mismatch"))
	}
	a.Target.Path = c.Path
	if a.Phase == "submission_unknown" {
		r, e := s.find(a)
		if e != nil {
			return s.failed(a, e)
		}
		a, e = s.bind(a, r)
		if e != nil || a.Phase != "linked" {
			return a, e
		}
	}
	x, e := s.fetch(a)
	if e != nil {
		return s.failed(a, e)
	}
	raw, e := json.Marshal(x)
	if e != nil {
		return a, e
	}
	e = s.db.QueryRowContext(s.ctx, `UPDATE external_execution SET snapshot=?,last_sync=?,sync_error=''
WHERE operation_id=? RETURNING last_sync`, string(raw), time.Now().UTC().Format(time.RFC3339Nano), a.OperationID).Scan(&a.LastSync)
	if e != nil {
		return a, e
	}
	a.Snapshot, a.SyncError = x, ""
	return a, nil
}

func (s *Service) Run() {
	for s.ctx.Err() == nil {
		s.sweep(s.ctx, time.Now())
		select {
		case <-s.ctx.Done():
			return
		case <-time.After(time.Duration(15+randv2.IntN(16)) * time.Second):
		}
	}
}
func (s *Service) sweep(ctx context.Context, now time.Time) {
	rows, e := s.db.QueryContext(ctx, "SELECT item FROM external_execution WHERE phase<>'pending'")
	if e != nil {
		if ctx.Err() == nil {
			log.Print("multica: cannot read sync queue")
		}
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			break
		}
		ids = append(ids, id)
	}
	if errors.Join(e, rows.Err(), rows.Close()) != nil {
		log.Print("multica: incomplete sync queue")
		return
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		if now.Before(s.next[id]) {
			continue
		}
		a, err := s.Sync(id)
		if err != nil && ctx.Err() == nil {
			log.Print("multica: could not persist sync result")
		}
		switch {
		case err != nil || a.SyncError != "":
			s.next[id] = now.Add(time.Minute)
		case a.Snapshot.Status == "done" || a.Snapshot.Status == "cancelled":
			active := false
			for _, r := range a.Snapshot.Runs {
				if r.Status == "running" || r.Status == "queued" || r.Status == "dispatched" {
					active = true
				}
			}
			if !active {
				s.next[id] = now.Add(3 * time.Minute)
			}
		}
	}
}
