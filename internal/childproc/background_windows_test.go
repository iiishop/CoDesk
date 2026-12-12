package childproc

import (
	"os/exec"
	"testing"
)

func TestHidden(t *testing.T) {
	for _, cmd := range []*exec.Cmd{Command("node"), CommandContext(t.Context(), "node")} {
		if a := cmd.SysProcAttr; a == nil || !a.HideWindow || a.CreationFlags&0x08000000 == 0 {
			t.Fatal("background console visible")
		}
	}
}
