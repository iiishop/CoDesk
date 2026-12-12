//go:build !windows

package localipc

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

type socket struct {
	*net.UnixListener
	dir string
}

func private(i os.FileInfo) bool {
	return i.Mode().Perm()&0077 == 0 && i.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid())
}
func endpoint(root, epoch string) string {
	return filepath.Join("/tmp", "codesk-"+epoch, "ipc")
}
func listen(path string) (listener, error) {
	dir := filepath.Dir(path)
	if e := os.Mkdir(dir, 0700); e != nil {
		return nil, e
	}
	l, e := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if e != nil {
		return nil, errors.Join(e, os.Remove(dir))
	}
	s := socket{l, dir}
	if e = os.Chmod(path, 0600); e != nil {
		return nil, errors.Join(e, s.Close())
	}
	return s, nil
}
func (s socket) Close() error { return errors.Join(s.UnixListener.Close(), os.Remove(s.dir)) }
func (s socket) accept() (connection, error) {
	c, e := s.AcceptUnix()
	if e != nil {
		return nil, e
	}
	return check(c)
}
func check(c *net.UnixConn) (connection, error) {
	var result error
	raw, e := c.SyscallConn()
	if e == nil {
		e = raw.Control(func(fd uintptr) {
			uid, e := peer(int(fd))
			if e != nil || uid != uint32(os.Geteuid()) {
				result = denied
			}
		})
	}
	if e != nil || result != nil {
		return nil, errors.Join(e, result, c.Close())
	}
	return c, nil
}
func dial(path string) (connection, error) {
	c, e := net.DialTimeout("unix", path, 2*time.Second)
	if e != nil {
		return nil, e
	}
	return check(c.(*net.UnixConn))
}
