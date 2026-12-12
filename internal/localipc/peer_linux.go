package localipc

import "golang.org/x/sys/unix"

func peer(fd int) (uint32, error) {
	c, e := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	if e != nil {
		return 0, e
	}
	return c.Uid, nil
}
