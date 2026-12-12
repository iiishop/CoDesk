package desktop

import (
	"bufio"
	"fmt"
	"log"
	"os"
	"strconv"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	we "github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/w32"
)

// Wails 3.1.0 creates one message window during SystemTray.New on a
// running app, and assigns sequential IDs starting at 1. This isolated
// helper owns every tray. Capture the window only during synchronous
// creation, on the UI thread. A changed mapping fails closed.
type trayRegistration struct {
	creating bool
	hwnd     w32.HWND
	uid      uint32
}

func (r *trayRegistration) intercept(hwnd uintptr, msg uint32, _, _ uintptr) (uintptr, bool) {
	if r.creating && msg == w32.WM_CREATE {
		r.hwnd = hwnd
	}
	return 0, false
}
func (r *trayRegistration) registered() bool {
	if r.hwnd == 0 {
		return false
	}
	// Verify the actual shell entry even when Explorer hides its rectangle
	// in overflow. NIM_MODIFY cannot create a missing or duplicate icon.
	nid := w32.NOTIFYICONDATA{HWnd: r.hwnd, UID: r.uid, UFlags: w32.NIF_TIP | w32.NIF_SHOWTIP}
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.SzTip = [128]uint16{'C', 'o', 'D', 'e', 's', 'k'}
	return w32.ShellNotifyIcon(w32.NIM_MODIFY, &nid)
}
func TrayHelper() error {
	var reg trayRegistration
	app := application.New(application.Options{Name: "CoDesk", Windows: application.WindowsOptions{DisableQuitOnLastWindowClosed: true, WndProcInterceptor: reg.intercept}})
	action := func(v string) {
		if _, err := fmt.Fprintln(os.Stdout, "codesk-tray", v); err != nil {
			log.Print(err)
			app.Quit()
		}
	}
	app.Event.OnApplicationEvent(we.Windows.ApplicationStarted, func(*application.ApplicationEvent) {
		go reg.monitor(app, action)
	})
	return app.Run()
}

func readTrayCounts(app *application.App, counts chan<- int64) {
	defer close(counts)
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		if n, err := strconv.ParseInt(scan.Text(), 10, 64); err == nil {
			select {
			case counts <- n:
			case <-app.Context().Done():
				return
			}
		}
	}
	if err := scan.Err(); err != nil {
		log.Print(err)
	}
}

func (reg *trayRegistration) monitor(app *application.App, action func(string)) {
	counts := make(chan int64, 1)
	go readTrayCounts(app, counts)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	var icon *application.SystemTray
	var update func(int64)
	var unread int64
	misses := 0
	check := func() {
		ready := application.InvokeSyncWithResult(func() bool {
			// Allow Wails' TaskbarCreated recovery first. Retry a failed
			// initial NIM_ADD if the shell came up without a broadcast.
			if icon == nil || misses >= 3 {
				if icon != nil {
					icon.Destroy()
				}
				reg.uid++
				reg.hwnd = 0
				reg.creating = true
				icon, update = tray(app, action)
				reg.creating = false
				update(unread)
				misses = 0
			}
			return reg.registered()
		})
		if ready {
			misses = 0
			action("ready")
		} else {
			misses++
			action("lost")
		}
	}
	check()
	for {
		select {
		case <-app.Context().Done():
			return
		case n, ok := <-counts:
			if !ok {
				app.Quit()
				return
			}
			unread = n
			update(n)
		case <-ticker.C:
			check()
		}
	}
}
