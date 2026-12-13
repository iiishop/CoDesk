package canvas

import (
	"github.com/iiishop/CoDesk/internal/access"
	"testing"
)

func TestUnregisteredCanvasModel(t *testing.T) {
	if _, err := new(Service).Ask(AskRequest{}); err != access.ErrRestricted {
		t.Fatal(err)
	}
}
