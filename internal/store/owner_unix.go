//go:build !windows

package store

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
)

func lockOwner(f *os.File) error {
	err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) {
		return ErrBusy
	}
	return err
}
