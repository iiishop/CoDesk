package extract

import (
	"errors"
	"golang.org/x/sys/unix"
)

// Check the effective sandbox before reporting readiness. Never accept an
// environment variable or a command-line flag as evidence of confinement.
func restrict() error {
	for _, path := range []string{"/Users", "/private/etc/passwd", "/private/tmp"} {
		e := unix.Access(path, unix.R_OK)
		if !errors.Is(e, unix.EPERM) && !errors.Is(e, unix.EACCES) {
			return ErrIsolation
		}
	}
	return nil
}
