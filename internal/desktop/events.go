package desktop

import (
	"context"
	"errors"
	"log"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/workspace"
	"github.com/wailsapp/wails/v3/pkg/application"
	we "github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

// EventService is the entire browser surface. Emission and native actions
// belong to the Go host only.
type EventService struct{ h *Host }
type Channels struct {
	Tray   string `json:"tray"`
	Native string `json:"native"`
}

func (a *EventService) Timeline(f events.Filter) ([]events.Event, error) {
	return a.h.engine.Timeline(f)
}
func (a *EventService) WorkItemEvents(id string) ([]events.Event, error) {
	return a.h.engine.WorkItemEvents(id)
}
func (a *EventService) Trace(id string) (events.Chain, error) { return a.h.engine.Trace(id) }
func (a *EventService) Inbox() (events.Box, error)            { return a.h.engine.Inbox() }
func (a *EventService) MarkRead(id string) error              { return a.h.engine.MarkRead(id) }
func (a *EventService) Organization(id string) (events.Organization, error) {
	return a.h.engine.Organization(id)
}
func (a *EventService) SetPending(id string, expected events.Organization, pending bool) error {
	return a.h.engine.SetPending(id, expected, pending)
}
func (a *EventService) GetSettings() (events.Settings, error) { return a.h.engine.Settings() }
func (a *EventService) Channels() Channels {
	h := a.h
	c := Channels{Tray: "unavailable", Native: h.status.Load().(string)}
	if h.ready.Load() {
		c.Tray = "ready"
	}
	return c
}
func (a *EventService) SaveSettings(s events.Settings) error {
	h := a.h
	h.config.Lock()
	defer h.config.Unlock()
	if err := events.Validate(s); err != nil {
		return err
	}
	if s.Native && h.status.Load() != "ready" {
		if code := h.activate(true); code != "" {
			s.Native = false
			if err := h.engine.Failure(code); err != nil {
				return err
			}
		}
	} else if !s.Native && h.supported() {
		h.status.Store("off")
	}
	if err := h.engine.Save(s); err != nil {
		return err
	}
	h.resident.Store(s.Resident)
	return nil
}

type Host struct {
	api                           *EventService
	engine                        *events.Engine
	insights                      chan struct{}
	app                           *application.App
	window                        *application.WebviewWindow
	resident, ready, exit, logout atomic.Bool
	status                        atomic.Value
	config                        sync.Mutex
	enable                        func(bool) string
	native                        *notifications.NotificationService
	trayCount                     chan int64
	helperDone                    chan struct{}
	trayChanged                   func()
	stopHelper                    context.CancelFunc
	attached                      atomic.Bool
}

func newHost(engine *events.Engine) *Host {
	h := &Host{engine: engine, trayCount: make(chan int64, 1)}
	h.api = &EventService{h}
	h.enable = h.initNative
	h.status.Store("unavailable")
	if h.supported() {
		h.status.Store("off")
	}
	return h
}
func (h *Host) supported() bool { return runtime.GOOS == "darwin" || runtime.GOOS == "windows" }
func NewHost(s *Service, local *workspace.Service) *Host {
	h := newHost(s.engine)
	h.insights = s.insights
	workspace.OnReminderChange(local, h.engine.Signal)
	return h
}
func (h *Host) hide() bool {
	return h.resident.Load() && h.ready.Load() && !h.exit.Load() && !h.logout.Load()
}
func (h *Host) exiting() bool { h.exit.Store(true); return true }
func (h *Host) session(_ uintptr, msg uint32, w, _ uintptr) (uintptr, bool) {
	switch msg {
	case 0x11:
		h.logout.Store(true) // WM_QUERYENDSESSION
	case 0x16:
		h.logout.Store(w != 0) // WM_ENDSESSION, including cancellation
	}
	return 0, false
}
func (h *Host) Quit() { h.exiting(); h.app.Quit() }
func (h *Host) show() {
	if h.exit.Load() || !h.attached.Load() {
		return
	}
	h.window.Show()
	h.window.UnMinimise()
	h.window.Focus()
}
func (h *Host) open(id string) { h.show(); h.app.Event.Emit("codesk:inbox", id) }
func (h *Host) Configure(o *application.Options, smoke bool) {
	o.Services = append(o.Services, application.NewService(h.api))
	o.ShouldQuit = h.exiting
	o.Windows.WndProcInterceptor = h.session
	if !smoke {
		o.SingleInstance.OnSecondInstanceLaunch = func(application.SecondInstanceData) { h.show() }
	}
}
func (h *Host) Attach(app *application.App, w *application.WebviewWindow, smoke bool) {
	h.app, h.window = app, w
	h.attached.Store(true)
	h.trayChanged = func() { app.Event.Emit("codesk:tray") }
	if !smoke && runtime.GOOS == "windows" {
		h.helperDone = make(chan struct{})
		ctx, cancel := context.WithCancel(app.Context())
		h.stopHelper = cancel
		started := make(chan struct{}, 1)
		app.Event.OnApplicationEvent(we.Common.ApplicationStarted, func(*application.ApplicationEvent) {
			select {
			case started <- struct{}{}:
			default:
			}
		})
		go func() {
			defer close(h.helperDone)
			select {
			case <-ctx.Done():
				return
			case <-started:
				h.helper(ctx)
			}
		}()
	}
	app.OnShutdown(func() {
		h.exiting()
	})
	w.RegisterHook(we.Common.WindowClosing, func(ev *application.WindowEvent) {
		if h.hide() {
			ev.Cancel()
			w.Hide()
		}
	})
	w.OnWindowEvent(we.Common.WindowFocus, func(*application.WindowEvent) { h.engine.Signal() })
	app.Event.OnApplicationEvent(we.Common.SystemDidWake, func(*application.ApplicationEvent) { h.engine.Signal() })
	app.Event.OnApplicationEvent(we.Mac.ApplicationDidBecomeActive, func(*application.ApplicationEvent) { h.engine.Signal() })
	app.Event.OnApplicationEvent(we.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		if !smoke && runtime.GOOS == "darwin" {
			h.startTray()
		}
		go h.run()
	})
}
func (h *Host) run() {
	if err := h.engine.Recover(); err != nil {
		log.Printf("event recovery: %v", err)
		return
	}
	h.config.Lock()
	s, err := h.engine.Settings()
	if err == nil {
		h.resident.Store(s.Resident)
		if s.Native {
			if code := h.activate(false); code != "" {
				err = h.engine.Failure(code)
			}
		}
	}
	h.config.Unlock()
	if err != nil {
		log.Printf("event startup: %v", err)
	}
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for !h.exit.Load() {
		if err := h.engine.Scan(); err != nil {
			log.Printf("event scan: %v", err)
		} else {
			h.config.Lock()
			err := h.engine.Dispatch(func() bool { return h.exit.Load() || h.window.IsVisible() && !h.window.IsMinimised() }, h.send)
			h.config.Unlock()
			if err != nil {
				log.Printf("notification ledger: %v", err)
			}
			if box, err := h.api.Inbox(); err != nil {
				log.Printf("inbox: %v", err)
			} else {
				select {
				case h.trayCount <- box.Unread:
				default:
				}
				h.app.Event.Emit("codesk:events")
				select {
				case h.insights <- struct{}{}:
				default:
				}
			}
		}
		select {
		case <-h.app.Context().Done():
			return
		case <-ticker.C:
		case <-h.engine.Wake:
		}
	}
}

func (h *Host) activate(prompt bool) (code string) {
	defer func() {
		if recover() != nil {
			code = "init_failed"
		}
		if code == "" {
			h.status.Store("ready")
		} else {
			h.status.Store(code)
		}
	}()
	return h.enable(prompt)
}
func (h *Host) initNative(prompt bool) string {
	if !h.supported() {
		return "unavailable"
	}
	if h.native == nil {
		n := notifications.New()
		if err := n.ServiceStartup(h.app.Context(), application.ServiceOptions{}); err != nil {
			return "init_failed"
		}
		h.native = n
		n.OnNotificationResponse(func(r notifications.NotificationResult) {
			if r.Error == nil && !h.exit.Load() && h.engine.CanOpen(r.Response.ID) {
				h.open(r.Response.ID)
			}
		})
	}
	authorize := h.native.CheckNotificationAuthorization
	if prompt {
		authorize = h.native.RequestNotificationAuthorization
	}
	allowed, err := authorize()
	if err != nil {
		return "init_failed"
	}
	if !allowed {
		return "permission_denied"
	}
	return ""
}
func (h *Host) send(id string, count int) (code string) {
	defer func() {
		if recover() != nil {
			code = "send_failed"
		}
		if code != "" && code != "invalidated" && code != "foreground" {
			h.status.Store(code)
		}
	}()
	if h.exit.Load() {
		return "invalidated"
	}
	if h.native == nil {
		return "init_failed"
	}
	allowed, err := h.native.CheckNotificationAuthorization()
	if err != nil {
		return "init_failed"
	}
	if !allowed {
		return "permission_denied"
	}
	if h.exit.Load() {
		return "invalidated"
	}
	if h.window.IsVisible() && !h.window.IsMinimised() {
		return "foreground"
	}
	count, err = h.engine.Recheck(id)
	if err != nil {
		log.Printf("notification recheck: %v", err)
		return "send_failed"
	}
	if count == 0 {
		return "invalidated"
	}
	if err = h.native.SendNotification(notifications.NotificationOptions{ID: id, Title: "CoDesk", Body: "打开 CoDesk 查看提醒。"}); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return "unconfirmed"
		}
		return "send_failed"
	}
	return ""
}
func (h *Host) Close() {
	h.exiting()
	if h.helperDone != nil {
		h.stopHelper()
		select {
		case <-h.helperDone:
		case <-time.After(2 * time.Second):
			log.Print("tray helper did not exit before shutdown deadline")
		}
	}
	if h.config.TryLock() {
		defer h.config.Unlock()
		if h.native != nil {
			if err := h.native.ServiceShutdown(); err != nil {
				log.Printf("notification shutdown: %v", err)
			}
		}
	}
}

func (a *EventService) GetReminderRules() (events.ReminderRules, error) {
	return a.h.engine.ReminderRules()
}
func (a *EventService) SaveReminderRules(r events.ReminderRules) (events.ReminderRules, error) {
	return a.h.engine.SaveReminderRules(r)
}
func (a *EventService) ReminderBoard() (events.Board, error) { return a.h.engine.ReminderBoard() }
