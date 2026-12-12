package desktop

import (
	"testing"

	"github.com/wailsapp/wails/v3/pkg/w32"
)

func TestCaptureTrayWindow(t *testing.T) {
	var reg trayRegistration
	reg.intercept(1, w32.WM_CREATE, 0, 0)
	if reg.registered() {
		t.Fatal("unregistered helper marked ready")
	}
	reg.creating = true
	reg.intercept(2, w32.WM_CREATE, 0, 0)
	reg.creating = false
	reg.intercept(3, w32.WM_CREATE, 0, 0)
	if reg.hwnd != 2 {
		t.Fatal("captured wrong window")
	}
}
