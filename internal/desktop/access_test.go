package desktop

import (
	"github.com/iiishop/CoDesk/internal/connector"
	"slices"
	"testing"
)

func TestUnregisteredConnector(t *testing.T) {
	s, _, _, _, _, stop := New(t.Context(), t.TempDir(), "", "0.1.0", nil, nil)
	defer stop()
	for _, p := range s.connectors.List() {
		if slices.Contains(p.Capabilities, connector.DispatchWork) {
			t.Fatal(p)
		}
	}
}
