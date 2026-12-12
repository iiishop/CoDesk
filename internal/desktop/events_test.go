package desktop

import (
	"slices"
	"testing"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestCloseSafety(t *testing.T) {
	for _, reason := range []string{"quit", "update", "logout", "tray_lost"} {
		var h Host
		h.resident.Store(true)
		if h.hide() {
			t.Fatal("missing tray")
		}
		h.ready.Store(true)
		if !h.hide() {
			t.Fatal("resident ignored")
		}
		if reason == "tray_lost" {
			h.ready.Store(false)
		} else if reason == "logout" {
			h.session(0, 0x11, 0, 0)
		} else {
			h.exiting()
		}
		if h.hide() {
			t.Fatalf("intercepted %s", reason)
		}
	}
}
func TestOptionalFailure(t *testing.T) {
	db, err := store.Open(t.Context(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h := newHost(events.New(db))
	h.enable = func(bool) string { return "permission_denied" }
	s, err := h.api.GetSettings()
	if err != nil || s.Native || s.Resident {
		t.Fatal(s, err)
	}
	s.Native = true
	if err = h.api.SaveSettings(s); err != nil {
		t.Fatal(err)
	}
	s, err = h.api.GetSettings()
	if err != nil || s.Native || h.api.Channels().Native != "permission_denied" {
		t.Fatal(s, err)
	}
	if _, err = h.api.Inbox(); err != nil {
		t.Fatal(err)
	}
}

func TestInitFailureLedger(t *testing.T) {
	db, err := store.Open(t.Context(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h := newHost(events.New(db))
	h.enable = func(bool) string { panic("native startup") }
	s, err := h.api.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	s.Native = true
	if err = h.api.SaveSettings(s); err != nil {
		t.Fatal(err)
	}
	list, err := h.api.Timeline(events.Filter{Outcome: "failed"})
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	chain, err := h.api.Trace(list[0].ID)
	if err != nil || len(chain.Deliveries) != 1 || chain.Deliveries[0].ErrorCode != "init_failed" || len(chain.Items) != 0 {
		t.Fatal(chain, err)
	}
}

func TestTrayTransitions(t *testing.T) {
	h := newHost(nil)
	h.resident.Store(true)
	var got []string
	h.trayChanged = func() { got = append(got, h.api.Channels().Tray) }
	for _, v := range []string{"lost", "ready", "ready", "lost", "lost", "ready"} {
		h.action(v)
	}
	if !slices.Equal(got, []string{"ready", "unavailable", "ready"}) || !h.hide() {
		t.Fatal(got)
	}
	h.exiting()
	h.action("lost")
	if h.hide() || len(got) != 3 {
		t.Fatal("shutdown intercepted")
	}
}
