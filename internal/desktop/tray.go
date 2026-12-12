package desktop

import (
	"bufio"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/childproc"
	"github.com/wailsapp/wails/v3/pkg/application"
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
	case "ready", "lost":
		ready := cmd == "ready"
		if h.ready.Swap(ready) != ready {
			if !ready {
				h.show()
			}
			if h.trayChanged != nil {
				h.trayChanged()
			}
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
	h.action("ready")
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
func (h *Host) helper(ctx context.Context) {
	exe, err := os.Executable()
	if err != nil {
		log.Print(err)
		return
	}
	// GUI-subsystem parents need not have a valid stderr handle.
	// Let os/exec open NUL and explicitly inherit only the two protocol pipes.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := childproc.CommandContext(ctx, exe, "--tray-helper")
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
	// If Explorer or the helper UI hangs, EOF must revoke residency.
	watchdog := time.AfterFunc(20*time.Second, cancel)
	defer watchdog.Stop()
	scan := bufio.NewScanner(out)
	for scan.Scan() {
		if cmd, ok := strings.CutPrefix(scan.Text(), "codesk-tray "); ok {
			if cmd == "ready" || cmd == "lost" {
				watchdog.Reset(20 * time.Second)
			}
			h.action(cmd)
		}
	}
	close(done)
	cancel()
	h.action("lost")
	if err := scan.Err(); err != nil {
		log.Print(err)
	}
	if err := cmd.Wait(); err != nil && h.app.Context().Err() == nil {
		log.Print(err)
	}
}
