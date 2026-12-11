package update

import (
	"context"
	"errors"

	"golang.org/x/sys/windows"
)

func waitForExit(ctx context.Context, pid int) error {
	if pid <= 0 {
		return errors.New("invalid process ID")
	}
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	for ctx.Err() == nil {
		state, err := windows.WaitForSingleObject(process, 100)
		if err != nil {
			return err
		}
		if state == windows.WAIT_OBJECT_0 {
			return nil
		}
	}
	return ctx.Err()
}
