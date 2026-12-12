//go:build !windows

package childproc

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

const profile = `(version 1)
(deny default)
(deny network*)
(deny file-write*)
(deny process-fork)
(allow process-exec (literal (param "WORKER")))
(allow file-read* file-map-executable (literal (param "WORKER"))
  (subpath "/usr/lib") (subpath "/System/Library"))
(allow sysctl-read (sysctl-name "hw.ncpu") (sysctl-name "hw.pagesize"))
(allow signal (target self))`

func launch(ctx context.Context, exe string, args []string, child []*os.File, started func() error) error {
	path, e := filepath.EvalSymlinks(exe)
	if e != nil {
		return e
	}
	if runtime.GOOS == "darwin" {
		args = append([]string{"-p", profile, "-D", "WORKER=" + path, path}, args...)
		path = "/usr/bin/sandbox-exec"
	}
	cmd := CommandContext(ctx, path, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = child[0], child[1], child[2]
	cmd.Dir = "/"
	cmd.Env = environment
	if e = cmd.Start(); e != nil {
		return e
	}
	return errors.Join(started(), cmd.Wait())
}
