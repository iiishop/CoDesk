package localipc

import (
	"errors"
	"golang.org/x/sys/windows"
	"os"
	"sync"
	"unsafe"
)

func endpoint(root, epoch string) string { return `\\.\pipe\codesk-` + epoch }
func private(i os.FileInfo) bool         { return i.Mode().IsRegular() }
func identity(t windows.Token) (string, string, error) {
	u, e := t.GetTokenUser()
	if e != nil {
		return "", "", e
	}
	g, e := t.GetTokenGroups()
	if e != nil {
		return "", "", e
	}
	for _, v := range g.AllGroups() {
		if v.Attributes&windows.SE_GROUP_LOGON_ID == windows.SE_GROUP_LOGON_ID {
			return u.User.Sid.String(), v.Sid.String(), nil
		}
	}
	return "", "", denied
}
func checkPipe(h windows.Handle, client bool) (err error) {
	var pid uint32
	if client {
		err = windows.GetNamedPipeServerProcessId(h, &pid)
	} else {
		err = windows.GetNamedPipeClientProcessId(h, &pid)
	}
	if err != nil {
		return err
	}
	proc, e := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, windows.CloseHandle(proc)) }()
	var t windows.Token
	if e = windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &t); e != nil {
		return e
	}
	defer func() { err = errors.Join(err, t.Close()) }()
	u, s, e := identity(t)
	if e != nil {
		return e
	}
	a, b, e := identity(windows.GetCurrentProcessToken())
	if e != nil || u != a || s != b {
		return denied
	}
	return nil
}

type pipeListener struct {
	path    string
	mu      sync.Mutex
	closed  bool
	pending windows.Handle
	op      *windows.Overlapped
}

func (p *pipeListener) create(first bool) error {
	_, sid, e := identity(windows.GetCurrentProcessToken())
	if e != nil {
		return e
	}
	sd, e := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + sid + ")")
	if e != nil {
		return e
	}
	attr := windows.SecurityAttributes{SecurityDescriptor: sd}
	attr.Length = uint32(unsafe.Sizeof(attr))
	name, e := windows.UTF16PtrFromString(p.path)
	if e != nil {
		return e
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	p.pending, e = windows.CreateNamedPipe(name, flags, windows.PIPE_REJECT_REMOTE_CLIENTS, 32, 65536, 65536, 0, &attr)
	return e
}
func listen(path string) (listener, error) { p := &pipeListener{path: path}; return p, p.create(true) }
func (p *pipeListener) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	if p.op != nil {
		e := windows.CancelIoEx(p.pending, p.op)
		if errors.Is(e, windows.ERROR_NOT_FOUND) {
			return nil
		}
		return e
	}
	if p.pending == windows.InvalidHandle {
		return nil
	}
	return windows.CloseHandle(p.pending)
}
func (p *pipeListener) accept() (c connection, err error) {
	event, e := windows.CreateEvent(nil, 1, 0, nil)
	if e != nil {
		return nil, e
	}
	defer func() { err = errors.Join(err, windows.CloseHandle(event)) }()
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, os.ErrClosed
	}
	h := p.pending
	op := &windows.Overlapped{HEvent: event}
	p.op = op
	e = windows.ConnectNamedPipe(h, op)
	p.mu.Unlock()
	if errors.Is(e, windows.ERROR_IO_PENDING) {
		var n uint32
		e = windows.GetOverlappedResult(h, op, &n, true)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.op = nil
	if p.closed {
		p.pending = windows.InvalidHandle
		return nil, errors.Join(os.ErrClosed, windows.CloseHandle(h))
	}
	if e != nil && !errors.Is(e, windows.ERROR_PIPE_CONNECTED) {
		return nil, e
	}
	if e = p.create(false); e != nil {
		return nil, errors.Join(e, windows.CloseHandle(h))
	}
	if e = checkPipe(h, false); e != nil {
		return nil, errors.Join(e, windows.CloseHandle(h))
	}
	return os.NewFile(uintptr(h), p.path), nil
}
func dial(path string) (connection, error) {
	name, e := windows.UTF16PtrFromString(path)
	if e != nil {
		return nil, e
	}
	h, e := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
	if e != nil {
		return nil, e
	}
	if e = checkPipe(h, true); e != nil {
		return nil, errors.Join(e, windows.CloseHandle(h))
	}
	return os.NewFile(uintptr(h), path), nil
}
