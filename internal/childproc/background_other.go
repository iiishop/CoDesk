//go:build !windows

package childproc

import "os/exec"

func background(cmd *exec.Cmd) *exec.Cmd { return cmd }
