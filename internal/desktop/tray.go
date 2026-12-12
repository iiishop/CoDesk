package desktop

import (
	"bufio"
	_ "embed"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	we "github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed tray.png
var trayIcon []byte

func tray(app *application.App, action func(string)) (*application.SystemTray, func(int64)) {
	menu := app.NewMenu()
	menu.Add("显示 CoDesk").OnClick(func(*application.Context) { action("show") })
	item := menu.Add("打开收件箱").OnClick(func(*application.Context) { action("inbox") })
	menu.Add("退出 CoDesk").OnClick(func(*application.Context) { action("quit") })
	t := app.SystemTray.New()
	t.SetIcon(trayIcon).SetMenu(menu).OnClick(func() { action("show") }).OnRightClick(t.OpenMenu)
	return t, func(n int64) {
		application.InvokeSync(func() { item.SetLabel(fmt.Sprintf("打开收件箱 · %d 条未读", n)); menu.Update() })
	}
}
func (h *Host) action(cmd string) {
	if h.exit.Load() {
		return
	}
	switch cmd {
	case "ready":
		h.ready.Store(true)
	case "lost":
		if h.ready.Swap(false) {
			h.show()
		}
	case "show":
		h.show()
	case "inbox":
		h.open("")
	case "quit":
		go h.Quit()
	}
}
func (h *Host) startTray() {
	defer func() {
		if recover() != nil {
			log.Print("tray unavailable")
			h.action("lost")
		}
	}()

	_, update := tray(h.app, h.action)
	h.ready.Store(true)
	go func() {
		for {
			select {
			case <-h.app.Context().Done():
				return
			case n := <-h.trayCount:
				update(n)
			}
		}
	}()
}

// Windows Wails fatals on CreateWindowEx failure. The helper owns only the
// tray, never the data root, update guard, webview, or any service bindings.
// Both pipes are inherited handles, not a listening port.
func (h *Host) helper() {
	exe, err := os.Executable()
	if err != nil {
		log.Print(err)
		return
	}
	cmd := exec.CommandContext(h.app.Context(), exe, "--tray-helper")
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		log.Print(err)
		return
	}
	defer func() {
		if err := in.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
			log.Print(err)
		}
	}()
	out, err := cmd.StdoutPipe()
	if err != nil {
		log.Print(err)
		return
	}
	if err = cmd.Start(); err != nil {
		log.Print(err)
		return
	}
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-done:
				return
			case n := <-h.trayCount:
				if _, err := fmt.Fprintln(in, n); err != nil {
					log.Print(err)
					return
				}
			}
		}
	}()
	scan := bufio.NewScanner(out)
	for scan.Scan() {
		if cmd, ok := strings.CutPrefix(scan.Text(), "codesk-tray "); ok {
			h.action(cmd)
		}
	}
	close(done)
	h.action("lost")
	if err := scan.Err(); err != nil {
		log.Print(err)
	}
	if err := cmd.Wait(); err != nil && h.app.Context().Err() == nil {
		log.Print(err)
	}
}

// The public Wails PositionWindow implementation checks Shell_NotifyIconGetRect
// before setting bounds. Use a nonvisual target so a probe never moves a window.
type trayProbe struct{ application.Window }

func (trayProbe) Bounds() application.Rect   { return application.Rect{Width: 1, Height: 1} }
func (trayProbe) SetBounds(application.Rect) {}
func TrayHelper() error {
	app := application.New(application.Options{Name: "CoDesk", Windows: application.WindowsOptions{DisableQuitOnLastWindowClosed: true}})
	action := func(v string) {
		if _, err := fmt.Fprintln(os.Stdout, "codesk-tray", v); err != nil {
			log.Print(err)
			app.Quit()
		}
	}
	t, update := tray(app, action)
	app.Event.OnApplicationEvent(we.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		go func() {
			scan := bufio.NewScanner(os.Stdin)
			for scan.Scan() {
				if n, err := strconv.ParseInt(scan.Text(), 10, 64); err == nil {
					update(n)
				}
			}
			if err := scan.Err(); err != nil {
				log.Print(err)
			}
			app.Quit()
		}()
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			if t.PositionWindow(trayProbe{}, 0) == nil {
				action("ready")
			} else {
				action("lost")
			}
			select {
			case <-app.Context().Done():
				return
			case <-ticker.C:
			}
		}
	})
	return app.Run()
}
