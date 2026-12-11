//go:build !windows

package update

import (
	"context"
	"errors"
	"golang.org/x/sys/unix"
	"os"
	"syscall"
	"time"
)

func waitForExit(ctx context.Context, pid int) error {
	if pid <= 0 {
		return errors.New("invalid process ID")
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		if err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func lock(file *os.File, exclusive bool) error {
	mode := unix.LOCK_SH
	if exclusive {
		mode = unix.LOCK_EX
	}
	err := unix.Flock(int(file.Fd()), mode|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) {
		return ErrWorkspaceBusy
	}
	return err
}
