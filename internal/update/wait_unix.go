//go:build !windows

package update

import (
	"context"
	"errors"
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
