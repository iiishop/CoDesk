package connector

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	randv2 "math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Config struct {
	Path      string `json:"path"`
	Workspace string `json:"workspace"`
	Project   string `json:"project"`
}

type Attachment struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	Size        int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
}
type Comment struct {
	ID          string       `json:"id"`
	Content     string       `json:"content"`
	Created     string       `json:"created_at"`
	Revision    int64        `json:"revision"`
	Attachments []Attachment `json:"attachments"`
}
type Run struct {
	ID        string `json:"id"`
	Issue     string `json:"issue_id"`
	Status    string `json:"status"`
	Created   string `json:"created_at"`
	Completed string `json:"completed_at"`
}
type PR struct {
	ID     string `json:"id"`
	URL    string `json:"html_url"`
	State  string `json:"state"`
	Merged string `json:"merged_at"`
}
type Snapshot struct {
	Status      string       `json:"status"`
	Revision    int64        `json:"revision"`
	Comments    []Comment    `json:"comments"`
	Attachments []Attachment `json:"attachments"`
	Runs        []Run        `json:"runs"`
	PRs         []PR         `json:"prs"`
}

type Dispatch struct {
	Ref         workspace.Ref `json:"ref"`
	Title       string        `json:"title"`
	Description string        `json:"description"`
	Project     string        `json:"project"`
	Assignee    string        `json:"assignee"`
}
type Execution struct {
	ProviderID  string   `json:"providerId"`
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
	adapter Adapter
	meta    Metadata
	engine  *events.Engine
	ctx     context.Context
	db      *store.DB
	mu      sync.Mutex
	sweepMu sync.Mutex
	next    map[string]time.Time
}

func (s *Service) Config() (c Config, err error) {
	raw, err := s.db.Get(s.ctx, s.meta.ProviderID+".config")
	if err == nil && raw != "" {
		err = json.Unmarshal([]byte(raw), &c)
	}
	return
}
func (s *Service) Configure(c Config) (result error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.adapter.Valid(c) && c != (Config{}) {
		return errors.New("invalid_connector_config")
	}
	b, e := json.Marshal(c)
	if e != nil {
		return e
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &result)
	if err = store.SetSetting(s.ctx, tx, s.meta.ProviderID+".config", string(b)); err != nil {
		return err
	}
	// Clearing credentials or switching workspaces invalidates queued observations.
	if _, err = tx.Exec(`UPDATE event_cursor SET authorized=0,state='',seq=seq+1
 WHERE authorized=1 AND subject_id IN (SELECT cursor_id FROM external_execution
 WHERE external_provider=? AND json_extract(request,'$.target.workspace')<>?)`, s.meta.ProviderID, c.Workspace); err != nil {
		return err
	}
	if err = tx.Commit(); err == nil {
		s.engine.Signal()
	}
	return err
}
func (s *Service) Probe(c Config) error {
	if !s.adapter.Valid(c) {
		return errors.New("invalid_connector_config")
	}
	return s.adapter.Probe(c)
}
func (s *Service) validDispatch(d Dispatch) bool {
	return d.Ref.Kind == "work_item" && d.Ref.ID != "" && d.Ref.Revision > 0 && strings.TrimSpace(d.Title) != "" && len(d.Title) <= 512 && len(d.Description) <= 131072 && !strings.ContainsRune(d.Title+d.Description, 0) && s.adapter.ValidDispatch(d)
}
func (s *Service) Prepare(d Dispatch) (Execution, error) {
	if !slices.Contains(s.meta.Capabilities, DispatchWork) {
		return Execution{}, unsupported
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	c, e := s.Config()
	if e != nil {
		return Execution{}, e
	}
	if !s.adapter.Valid(c) || !s.validDispatch(d) {
		return Execution{}, errors.New("invalid_dispatch")
	}
	c.Project = d.Project
	a := Execution{ProviderID: s.meta.ProviderID, OperationID: rand.Text(), Request: d, Target: c, Phase: "pending"}
	raw, e := json.Marshal(a)
	if e != nil {
		return Execution{}, e
	}
	var id string
	e = s.db.QueryRowContext(s.ctx, `INSERT INTO external_execution(item,external_provider,operation_id,request,phase)
SELECT id,?,?,?,'pending' FROM work_item WHERE id=? AND revision=? AND deleted=0 AND status<>'cancelled'
ON CONFLICT(item) DO UPDATE SET external_provider=excluded.external_provider,operation_id=excluded.operation_id,request=excluded.request
WHERE phase='pending' RETURNING operation_id`, s.meta.ProviderID, a.OperationID, string(raw), d.Ref.ID, d.Ref.Revision).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return Execution{}, workspace.ErrConflict
	}
	return a, e
}

func (s *Service) Get(id string) (Execution, error) {
	return s.load("item", id)
}
func (s *Service) load(column, id string) (a Execution, err error) {
	var req, snapshot, op, item string
	row := s.db.QueryRowContext(s.ctx, "SELECT item,request,operation_id,phase,coalesce(external_issue_id,''),identifier,snapshot,last_sync,sync_error FROM external_execution WHERE "+column+"=? AND external_provider=?", id, s.meta.ProviderID)
	var b Execution
	if err = row.Scan(&item, &req, &op, &a.Phase, &a.IssueID, &a.Identifier, &snapshot, &a.LastSync, &a.SyncError); err != nil {
		return
	}
	if err = json.Unmarshal([]byte(req), &b); err != nil {
		return
	}
	// v3 requests predate providerId. The row always scopes ownership.
	if item != b.Request.Ref.ID || b.Request.Project != b.Target.Project || !s.validDispatch(b.Request) ||
		op != b.OperationID || !s.adapter.Valid(b.Target) || (b.ProviderID != "" && b.ProviderID != s.meta.ProviderID) {
		return a, errors.New("invalid_dispatch_record")
	}
	a.ProviderID = s.meta.ProviderID
	a.OperationID, a.Request, a.Target = op, b.Request, b.Target
	err = json.Unmarshal([]byte(snapshot), &a.Snapshot)
	return
}

func (s *Service) Confirm(op string, confirmed bool) (Execution, error) {
	if !slices.Contains(s.meta.Capabilities, DispatchWork) {
		return Execution{}, unsupported
	}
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
	if !s.adapter.Valid(c) || c.Workspace != a.Target.Workspace || c.Path != a.Target.Path {
		return a, workspace.ErrConflict
	}
	if e = s.Probe(a.Target); e != nil {
		return a, e
	}
	r, e := s.adapter.Submit(a, func() error { return s.reserve(&a) })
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
(SELECT id FROM work_item WHERE revision=? AND deleted=0 AND status<>'cancelled') RETURNING item`,
		a.OperationID, a.Request.Ref.Revision).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return workspace.ErrConflict
	}
	if e != nil {
		return e
	}
	a.Phase = "submission_unknown"
	return nil
}
func (s *Service) bind(a Execution, r Link) (Execution, error) {
	if r.ID == "" || a.Phase != "submission_unknown" {
		return s.failed(a, errors.New("invalid_external_response"))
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
	if !slices.Contains(s.meta.Capabilities, SyncItems) {
		return Execution{}, unsupported
	}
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
	if !s.adapter.Valid(c) || c.Workspace != a.Target.Workspace {
		return s.failed(a, errors.New("workspace_mismatch"))
	}
	a.Target.Path = c.Path
	if a.Phase == "submission_unknown" {
		r, e := s.adapter.Find(a)
		if e != nil {
			return s.failed(a, e)
		}
		a, e = s.bind(a, r)
		if e != nil || a.Phase != "linked" {
			return a, e
		}
	}
	x, e := s.adapter.Fetch(a)
	if e != nil {
		return s.failed(a, e)
	}
	if err := s.persist(&a, x); err != nil {
		return a, err
	}
	a.Snapshot, a.SyncError = x, ""
	return a, nil
}

func (s *Service) Run() {
	for s.ctx.Err() == nil {
		s.Sweep(s.ctx, time.Now())
		select {
		case <-s.ctx.Done():
			return
		case <-time.After(time.Duration(15+randv2.IntN(16)) * time.Second):
		}
	}
}
func (s *Service) Sweep(ctx context.Context, now time.Time) {
	s.sweepMu.Lock()
	defer s.sweepMu.Unlock()
	rows, e := s.db.QueryContext(ctx, "SELECT item FROM external_execution WHERE phase<>'pending' AND external_provider=?", s.meta.ProviderID)
	if e != nil {
		if ctx.Err() == nil {
			log.Print("connector: cannot read sync queue")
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
		log.Print("connector: incomplete sync queue")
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
			log.Print("connector: could not persist sync result")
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
