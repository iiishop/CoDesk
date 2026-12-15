package desktop

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/canvas"
	"github.com/iiishop/CoDesk/internal/connector"
	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/localipc"
	"github.com/iiishop/CoDesk/internal/multica"
	"github.com/iiishop/CoDesk/internal/noderuntime"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/transfer"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Status struct {
	Version        string             `json:"version"`
	OS             string             `json:"os"`
	Architecture   string             `json:"architecture"`
	SQLiteHealthy  bool               `json:"sqliteHealthy"`
	FTS5Healthy    bool               `json:"fts5Healthy"`
	StorageError   string             `json:"storageError"`
	Node           noderuntime.Status `json:"node"`
	NodeInstall    NodeInstallation   `json:"nodeInstall"`
	PiState        string             `json:"piState"`
	PiError        string             `json:"piError"`
	DownloadLanes  int                `json:"downloadLanes"`
	PreviewUpdates bool               `json:"previewUpdates"`
	Update         update.Snapshot    `json:"update"`
	LastInstall    string             `json:"lastInstall"`
}

type NodeInstallation struct {
	FailedPhase   string `json:"failedPhase,omitempty"`
	Phase         string `json:"phase"`
	ReceivedBytes int64  `json:"receivedBytes"`
	TotalBytes    int64  `json:"totalBytes"`
	Message       string `json:"message"`
}

type Service struct {
	ctx        context.Context
	root       string
	sidecar    string
	db         *store.DB
	items      *workitem.Service
	connectors *connector.Registry
	engine     *events.Engine
	insights   chan struct{}
	updater    *update.Manager
	install    func(context.Context, *http.Client, string, int, transfer.Progress) error
	http       *http.Client
	quit       func()
	ready      func() error

	mu         sync.Mutex
	status     Status
	bridge     *pi.Bridge
	nodeBusy   bool
	nodeCancel context.CancelFunc
	installing bool
	closed     bool
	readySent  bool
	jobs       sync.WaitGroup
}

func New(ctx context.Context, root, sidecar, version string, quit func(), ready func() error) (*Service, *workspace.Service, *workspace.Agent, *canvas.Service, func(bool), func()) {
	ctx, cancel := context.WithCancel(ctx)
	updateClient := &http.Client{Timeout: 2 * time.Minute}
	s := &Service{ctx: ctx, root: root, sidecar: sidecar, install: noderuntime.InstallWithLanes, http: noderuntime.DownloadClient(), quit: quit, ready: ready,
		status: Status{DownloadLanes: transfer.DefaultLanes, Version: version, OS: runtime.GOOS, Architecture: runtime.GOARCH,
			Node: noderuntime.Status{State: "missing"}, PiState: "offline", NodeInstall: NodeInstallation{Phase: "idle"}}}
	if err := os.MkdirAll(root, 0700); err != nil {
		s.status.StorageError = err.Error()
	} else {
		db, err := store.Open(ctx, filepath.Join(root, store.Filename))
		if err != nil {
			s.status.StorageError = err.Error()
		} else {
			s.db = db
			s.items = workitem.New(ctx, db)

			s.status.SQLiteHealthy = true
			if err := db.Check(ctx); err != nil {
				s.status.StorageError = err.Error()
			} else {
				s.status.FTS5Healthy = true
			}
			preview, err := db.Get(ctx, "updates.preview")
			if err != nil {
				s.status.StorageError = err.Error()
			}
			s.status.PreviewUpdates = preview == "true"
			raw, err := db.Get(ctx, "download.lanes")
			if err != nil {
				s.status.StorageError = err.Error()
			} else if n, e := strconv.Atoi(raw); e == nil && strconv.Itoa(n) == raw && transfer.ValidLanes(n) {
				s.status.DownloadLanes = n
			}
		}
	}
	s.insights = make(chan struct{}, 1)
	s.engine = events.New(s.db)
	s.engine.AuthorizeReminder = workspace.ReminderAccess(s.db)
	if s.db != nil {
		s.connectors = connector.New(ctx, s.db, s.engine, observationOnly{multica.New(ctx)})
	}
	boards, canvasErr := canvas.New(ctx, s.db, root)
	if canvasErr != nil {
		s.status.StorageError = strings.TrimSpace(s.status.StorageError + "\n" + canvasErr.Error())
		s.status.SQLiteHealthy = false
	}
	local := workspace.New(ctx, s.db)
	if s.db != nil {
		if err := workspace.RecoverArchive(local); err != nil {
			s.status.StorageError = strings.TrimSpace(s.status.StorageError + "\n" + err.Error())
		}
	}
	bridgeForRun := func() *pi.Bridge {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.closed || s.installing {
			return nil
		}
		return s.bridge
	}
	canvas.Attach(boards, root, bridgeForRun)
	agent, err := workspace.NewAgentWithWork(local, root, bridgeForRun, workitem.Complete)
	if err != nil {
		s.status.StorageError = err.Error()
		s.status.SQLiteHealthy = false
	}
	s.updater = update.New(filepath.Join(root, "updates"), version, s.status.PreviewUpdates, updateClient)
	start := func(offline bool) {
		if offline {
			return
		}
		if s.connectors != nil {
			s.jobs.Add(1)
			go func() { defer s.jobs.Done(); s.connectors.Run() }()
		}
		if s.db != nil && agent != nil {
			s.jobs.Add(1)
			go func() { defer s.jobs.Done(); workspace.RunInsights(ctx, agent, s.insights) }()
		}
		s.jobs.Add(2)
		go func() {
			defer s.jobs.Done()
			if err := s.RefreshNode(); err != nil && ctx.Err() == nil {
				log.Print("startup node refresh failed")
			}
		}()
		go func() {
			defer s.jobs.Done()
			if err := s.runUpdate(s.updater.CheckAtStartup); err != nil && ctx.Err() == nil {
				log.Print("startup update check failed")
			}
		}()
	}
	var stopIPC func() error
	if s.db != nil && s.status.StorageError == "" {
		stopIPC, err = localipc.Start(root, local, s.db)
		if err != nil {
			s.status.StorageError = err.Error()
		}
	}
	closeService := func() {
		if stopIPC != nil {
			if err := stopIPC(); err != nil {
				log.Printf("IPC close: %v", err)
			}
		}
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		cancel()
		s.jobs.Wait()
		if s.bridge != nil {
			s.bridge.Close()
		}
		if s.db != nil {
			if err := s.db.Close(); err != nil {
				log.Printf("workspace close: %v", err)
			}
		}
	}
	return s, local, agent, boards, start, closeService
}

func (s *Service) GetStatus() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	view := s.status
	if s.bridge != nil && !s.bridge.Alive() && view.PiState == "ready" {
		view.PiState = "offline"
		view.PiError = s.bridge.Diagnostic()
	}
	view.Update = s.updater.Snapshot()
	view.LastInstall = update.LastResult(filepath.Join(s.root, "updates"))
	return view
}

// MarkReady is called after the web frontend has loaded and read the backend status.
func (s *Service) MarkReady() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.readySent || s.ready == nil {
		return nil
	}
	if !s.status.SQLiteHealthy || !s.status.FTS5Healthy {
		return errors.New("storage health check failed")
	}
	if err := s.ready(); err != nil {
		return err
	}
	s.readySent = true
	return nil
}

func (s *Service) begin() error {
	if s.closed || s.installing {
		return errors.New("CoDesk is closing for update")
	}
	s.jobs.Add(1)
	return nil
}

func (s *Service) beginNode(install bool) (context.Context, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.nodeBusy {
		return nil, errors.New("a Node operation is in progress")
	}
	if err := s.begin(); err != nil {
		return nil, err
	}
	s.nodeBusy = true
	if !install {
		return s.ctx, nil
	}
	ctx, cancel := context.WithCancel(s.ctx)
	s.nodeCancel = cancel
	s.status.NodeInstall = NodeInstallation{Phase: "downloading"}
	return ctx, nil
}

func (s *Service) endNode() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nodeBusy = false
	if s.nodeCancel != nil {
		s.nodeCancel()
		s.nodeCancel = nil
	}
	s.jobs.Done()
}

func (s *Service) RefreshNode() error {
	ctx, err := s.beginNode(false)
	if err != nil {
		return err
	}
	defer s.endNode()
	return s.refreshNode(ctx)
}

func (s *Service) SetNodePath(path string) error {
	path = strings.TrimSpace(path)
	if path != "" && !filepath.IsAbs(path) {
		return errors.New("enter an absolute Node executable path")
	}
	ctx, err := s.beginNode(false)
	if err != nil {
		return err
	}
	defer s.endNode()
	if s.db == nil {
		return errors.New("workspace settings are unavailable")
	}
	if err := s.db.Set(ctx, "node.path", path); err != nil {
		return err
	}
	return s.refreshNode(ctx)
}

func (s *Service) refreshNode(ctx context.Context) error {
	var manual string
	if s.db != nil {
		var err error
		manual, err = s.db.Get(ctx, "node.path")
		if err != nil {
			return err
		}
	}
	node := noderuntime.Probe(ctx, manual, filepath.Join(s.root, "node"))
	s.mu.Lock()
	previous := s.bridge
	s.bridge = nil
	s.status.Node = node
	s.status.PiState, s.status.PiError = "offline", ""
	if node.State == "ready" {
		s.status.PiState = "starting"
	}
	s.mu.Unlock()
	if previous != nil {
		previous.Close()
	}
	if node.State != "ready" {
		return ctx.Err()
	}
	bounded, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	bridge, err := pi.Start(bounded, node.Path, s.sidecar, filepath.Join(s.root, "pi"))
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil {
		s.status.PiState, s.status.PiError = "failed", err.Error()
		return err
	}
	s.bridge, s.status.PiState = bridge, "ready"
	if s.status.NodeInstall.Phase != "connecting" {
		s.status.NodeInstall = NodeInstallation{Phase: "idle"}
	}
	return nil
}

func (s *Service) InstallNode() error {
	ctx, err := s.beginNode(true)
	if err != nil {
		return err
	}
	defer s.endNode()
	err = s.install(ctx, s.http, filepath.Join(s.root, "node"), s.downloadLanes(), func(received, total int64) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.status.NodeInstall.ReceivedBytes, s.status.NodeInstall.TotalBytes = received, total
	})
	if err == nil {
		s.mu.Lock()
		s.status.NodeInstall.Phase = "connecting"
		s.mu.Unlock()
		// Publication completed. Refresh independently of cancellation of the transfer.
		err = s.refreshNode(s.ctx)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	installState := &s.status.NodeInstall
	if err == nil && s.status.Node.State != "ready" {
		err = errors.New("installed Node runtime could not be detected")
	}
	if err == nil {
		installState.Phase = "ready"
	} else if s.status.Node.State == "ready" && s.status.PiState == "ready" && s.bridge != nil && s.bridge.Alive() {
		*installState = NodeInstallation{Phase: "idle"}
	} else {
		installState.FailedPhase = installState.Phase
		var failure *noderuntime.InstallError
		if errors.As(err, &failure) {
			installState.FailedPhase = failure.Phase
		}
		installState.Phase, installState.Message = "failed", err.Error()
		if errors.Is(err, context.Canceled) {
			installState.Phase = "cancelled"
		}
	}
	return err
}

func (s *Service) CancelNodeInstall() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.nodeCancel != nil {
		s.nodeCancel()
	}
}

func (s *Service) runUpdate(f func(context.Context) error) error {
	s.mu.Lock()
	err := s.begin()
	s.mu.Unlock()
	if err != nil {
		return err
	}
	defer s.jobs.Done()
	return f(s.ctx)
}

func (s *Service) CheckUpdate() error { return s.runUpdate(s.updater.Check) }
func (s *Service) DownloadUpdate() error {
	return s.runUpdate(func(ctx context.Context) error { return s.updater.DownloadWithLanes(ctx, s.downloadLanes()) })
}
func (s *Service) CancelUpdate() { s.updater.Cancel() }

func (s *Service) downloadLanes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status.DownloadLanes
}

func (s *Service) SetDownloadLanes(lanes int) error {
	if !transfer.ValidLanes(lanes) {
		return errors.New("invalid download lanes")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.installing || s.db == nil {
		return errors.New("update settings are unavailable")
	}
	if err := s.db.Set(s.ctx, "download.lanes", strconv.Itoa(lanes)); err != nil {
		return err
	}
	s.status.DownloadLanes = lanes
	return nil
}

func (s *Service) SetPreviewUpdates(enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.installing || s.db == nil {
		return errors.New("update settings are unavailable")
	}
	previous := s.status.PreviewUpdates
	if err := s.updater.SetPreview(enabled); err != nil {
		return err
	}
	value := "false"
	if enabled {
		value = "true"
	}
	if err := s.db.Set(s.ctx, "updates.preview", value); err != nil {
		return errors.Join(err, s.updater.SetPreview(previous))
	}
	s.status.PreviewUpdates = enabled
	return nil
}

func (s *Service) InstallUpdate() error {
	s.mu.Lock()
	if s.nodeBusy || !s.status.SQLiteHealthy || !s.status.FTS5Healthy {
		s.mu.Unlock()
		return errors.New("updates require healthy storage and no Node operation in progress")
	}
	if err := s.begin(); err != nil {
		s.mu.Unlock()
		return err
	}
	s.installing = true
	s.mu.Unlock()
	err := s.updater.Install(s.ctx)
	s.jobs.Done()
	if err != nil {
		s.mu.Lock()
		s.installing = false
		s.mu.Unlock()
		return err
	}
	s.quit()
	return nil
}

var errStorage = errors.New("workspace storage is unavailable")

func (s *Service) ListWorkItems() ([]workitem.Item, error) {
	if s.items == nil {
		return nil, errStorage
	}
	return s.items.List()
}
func (s *Service) GetWorkItem(id string) (workitem.Item, error) {
	if s.items == nil {
		return workitem.Item{}, errStorage
	}
	return s.items.Get(id)
}
func (s *Service) SaveWorkItem(d workitem.Draft) (workitem.Item, error) {
	if s.items == nil {
		return workitem.Item{}, errStorage
	}
	item, err := s.items.Save(d)
	if err == nil {
		s.engine.Signal()
	}
	return item, err
}

func (s *Service) ListConnectors() ([]connector.Metadata, error) {
	if s.connectors == nil {
		return nil, errStorage
	}
	return s.connectors.List(), nil
}
func (s *Service) provider(id string) (*connector.Service, error) {
	if s.connectors == nil {
		return nil, errStorage
	}
	return s.connectors.Provider(id)
}
func (s *Service) GetConnectorConfig(providerID string) (connector.Config, error) {
	p, err := s.provider(providerID)
	if err != nil {
		return connector.Config{}, err
	}
	return p.Config()
}
func (s *Service) SaveConnectorConfig(providerID string, c connector.Config) error {
	p, err := s.provider(providerID)
	if err != nil {
		return err
	}
	return p.Configure(c)
}
func (s *Service) CheckConnector(providerID string, c connector.Config) error {
	p, err := s.provider(providerID)
	if err != nil {
		return err
	}
	return p.Probe(c)
}
func (s *Service) PrepareExternalDispatch(providerID string, d connector.Dispatch) (connector.Execution, error) {
	p, err := s.provider(providerID)
	if err != nil {
		return connector.Execution{}, err
	}
	return p.Prepare(d)
}
func (s *Service) ConfirmExternalDispatch(providerID string, operationID string, confirmed bool) (connector.Execution, error) {
	p, err := s.provider(providerID)
	if err != nil {
		return connector.Execution{}, err
	}
	return p.Confirm(operationID, confirmed)
}
func (s *Service) GetExternalExecution(providerID string, workItemID string) (connector.Execution, error) {
	p, err := s.provider(providerID)
	if err != nil {
		return connector.Execution{}, err
	}
	return p.Get(workItemID)
}
func (s *Service) SyncExternalExecution(providerID string, workItemID string) (connector.Execution, error) {
	p, err := s.provider(providerID)
	if err != nil {
		return connector.Execution{}, err
	}
	return p.Sync(workItemID)
}

// Reconciliation of earlier submissions remains available. New external
// writes need an attested audience and processor before registration.
type observationOnly struct{ connector.Adapter }

func (o observationOnly) Metadata() connector.Metadata {
	m := o.Adapter.Metadata()
	m.Capabilities = []string{connector.SyncItems, connector.EmitEvents}
	return m
}
