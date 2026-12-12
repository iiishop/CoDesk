package desktop

import (
	"strconv"
	"testing"
)

func TestDownloadPreference(t *testing.T) {
	root := t.TempDir()
	open := func(want int) (*Service, func()) {
		s, _, _, _, _, stop := New(t.Context(), root, "", "0.1.1", nil, nil)
		if got := s.GetStatus().DownloadLanes; got != want {
			stop()
			t.Fatalf("got %d want %d", got, want)
		}
		return s, stop
	}
	s, stop := open(8)
	for _, n := range []int{1, 2, 4, 8, 16} {
		if err := s.SetDownloadLanes(n); err != nil || s.GetStatus().DownloadLanes != n {
			t.Fatal(n, err)
		}
		if raw, err := s.db.Get(t.Context(), "download.lanes"); err != nil || raw != strconv.Itoa(n) {
			t.Fatal(raw, err)
		}
	}
	for _, n := range []int{-1, 0, 3, 32} {
		if s.SetDownloadLanes(n) == nil || s.GetStatus().DownloadLanes != 16 {
			t.Fatal(n)
		}
	}
	stop()
	s, stop = open(16)
	if err := s.db.Set(t.Context(), "download.lanes", "bad"); err != nil {
		t.Fatal(err)
	}
	stop()
	s, stop = open(8)
	stop()
	if s.SetDownloadLanes(1) == nil || s.GetStatus().DownloadLanes != 8 {
		t.Fatal("write after close")
	}
}
