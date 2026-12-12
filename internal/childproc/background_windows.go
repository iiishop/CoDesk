package childproc

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func background(cmd *exec.Cmd) *exec.Cmd {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd
}
