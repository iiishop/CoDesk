//go:build windows && amd64

package childproc

import (
	"context"
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Invoked by the native extract test only after a failed TXT launch.
// Baselines precede debugger attachment. Never send a real document.
func TestContainerStartupTrace(t *testing.T) {
	paths := flag.Args()
	if len(paths) != 4 || paths[0] != "startup-trace" {
		return
	}
	type trial struct {
		name, exe string
		mode      uint32
	}
	controls := []trial{
		{"CUI NO_WINDOW", paths[1], windows.CREATE_NO_WINDOW},
		{"CUI DETACHED", paths[1], windows.DETACHED_PROCESS},
		{"GUI NO_WINDOW", paths[2], windows.CREATE_NO_WINDOW},
		{"GUI DETACHED", paths[2], windows.DETACHED_PROCESS},
		{"production DETACHED", paths[3], windows.DETACHED_PROCESS},
	}
	var failed []trial
	for _, c := range controls {
		e := traceLaunch(t, c.exe, c.mode, false)
		t.Logf("%s baseline: %v", c.name, e)
		if e != nil {
			failed = append(failed, c)
		}
	}
	for _, c := range failed {
		t.Log("debugging", c.name)
		t.Logf("%s debug: %v", c.name, traceLaunch(t, c.exe, c.mode, true))
	}
}

func traceLaunch(t *testing.T, exe string, mode uint32, debug bool) (err error) {
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	port, e := windows.CreateIoCompletionPort(windows.InvalidHandle, 0, 0, 1)
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, windows.CloseHandle(port)) }()
	observe := func(job windows.Handle) error {
		link := [2]uintptr{1, uintptr(port)}
		_, e := windows.SetInformationJobObject(job, windows.JobObjectAssociateCompletionPortInformation, uintptr(unsafe.Pointer(&link)), uint32(unsafe.Sizeof(link)))
		return e
	}
	start := func(ctx context.Context, path string, args []string, child []*os.File, exchange func() error) error {
		if debug {
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			mode |= windows.DEBUG_ONLY_THIS_PROCESS
		}
		return launchContainer(ctx, path, args, child, mode, observe, func(pi windows.ProcessInformation) error {
			var session uint32
			sessionErr := windows.ProcessIdToSessionId(pi.ProcessId, &session)
			t.Logf("child pid=%d session=%d query=%v", pi.ProcessId, session, sessionErr)
			if !debug {
				return exchange()
			}
			done := make(chan error, 1)
			go func() { done <- exchange() }()
			e := debugEvents(t, pi)
			if e != nil {
				cancel()
				ok, _, stopErr := kernel.NewProc("DebugActiveProcessStop").Call(uintptr(pi.ProcessId))
				if ok == 0 {
					e = errors.Join(e, stopErr)
				}
			}
			return errors.Join(e, <-done)
		})
	}
	exchange := func(p Pipes) error {
		const marker = "CODESK-PARSER-1\n"
		buf := make([]byte, len(marker))
		if _, e := io.ReadFull(p.Output, buf); e != nil || string(buf) != marker {
			return errors.Join(errors.New("no ready"), e, p.Input.Close())
		}
		_, e := io.WriteString(p.Input, "sample")
		if e = errors.Join(e, p.Input.Close()); e != nil {
			return e
		}
		data, e := io.ReadAll(io.LimitReader(p.Output, 256))
		t.Logf("ready, synthetic TXT=%q", data)
		return e
	}
	err = isolated(ctx, exe, []string{"--codesk-parse", ".txt"}, exchange, start)
	for i := 0; i < 32; i++ {
		var msg uint32
		var key uintptr
		// Job packets return an integer PID in the OVERLAPPED slot.
		var pid uintptr
		ok, _, e := kernel.NewProc("GetQueuedCompletionStatus").Call(uintptr(port), uintptr(unsafe.Pointer(&msg)), uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&pid)), 100)
		if ok == 0 && errors.Is(e, windows.WAIT_TIMEOUT) {
			break
		}
		if ok == 0 {
			return errors.Join(err, e)
		}
		t.Logf("Job message=%d pid=%d (3 active process limit, 9 process memory limit)", msg, pid)
	}
	return err
}

var kernel = windows.NewLazySystemDLL("kernel32.dll")

// x64 DEBUG_EVENT, including padding before the aligned 160-byte union.
type debugEvent struct {
	code, pid, tid, pad uint32
	data                [20]uintptr
}

func debugEvents(t *testing.T, pi windows.ProcessInformation) error {
	wait := kernel.NewProc("WaitForDebugEventEx")
	resume := kernel.NewProc("ContinueDebugEvent")
	breakpoint := false
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		var ev debugEvent
		ok, _, e := wait.Call(uintptr(unsafe.Pointer(&ev)), 500)
		if ok == 0 {
			if errors.Is(e, windows.ERROR_SEM_TIMEOUT) {
				continue
			}
			return fmt.Errorf("wait debug event: %w", e)
		}
		status := uintptr(0x10002) // DBG_CONTINUE
		var eventErr error
		switch ev.code {
		case 1: // EXCEPTION_DEBUG_EVENT
			code := uint32(ev.data[0])
			t.Logf("EXCEPTION code=%#x address=%#x firstChance=%d", code, ev.data[2], uint32(ev.data[19]))
			if code == 0x80000003 && !breakpoint && uint32(ev.data[19]) == 1 && ev.tid == pi.ThreadId {
				breakpoint = true
			} else {
				status = 0x80010001
			} // DBG_EXCEPTION_NOT_HANDLED
		case 3, 6:
			label, base := "LOAD_DLL", ev.data[1]
			if ev.code == 3 {
				label, base = "CREATE_PROCESS", ev.data[3]
			}
			file := windows.Handle(ev.data[0])
			name := "<no file handle>"
			if file != 0 && file != windows.InvalidHandle {
				path := make([]uint16, 32768)
				n, e := windows.GetFinalPathNameByHandle(file, &path[0], uint32(len(path)), 0)
				if e == nil && n < uint32(len(path)) {
					name = filepath.Base(windows.UTF16ToString(path[:n]))
				} else {
					name = fmt.Sprint("path unavailable: ", e)
				}
				eventErr = windows.CloseHandle(file)
			}
			t.Logf("%s %q base=%#x", label, name, base)
		case 8:
			t.Logf("OUTPUT_DEBUG_STRING %q", debugString(pi.Process, ev))
		case 5:
			t.Logf("EXIT_PROCESS %#x", uint32(ev.data[0]))
		}
		ok, _, e = resume.Call(uintptr(ev.pid), uintptr(ev.tid), status)
		if ok == 0 {
			return errors.Join(eventErr, fmt.Errorf("continue debug event: %w", e))
		}
		if eventErr != nil || ev.code == 5 {
			return eventErr
		}
	}
	return context.DeadlineExceeded
}

func debugString(process windows.Handle, ev debugEvent) string {
	wide := uint16(ev.data[1]) != 0
	n := int(uint16(ev.data[1] >> 16))
	if wide {
		n *= 2
	}
	if n == 0 {
		return ""
	}
	buf := make([]byte, min(n, 2048))
	var read uintptr
	if e := windows.ReadProcessMemory(process, ev.data[0], &buf[0], uintptr(len(buf)), &read); e != nil {
		return e.Error()
	}
	buf = buf[:read]
	msg := strings.TrimRight(string(buf), "\x00")
	if wide {
		u := make([]uint16, len(buf)/2)
		for i := range u {
			u[i] = binary.LittleEndian.Uint16(buf[2*i:])
		}
		msg = windows.UTF16ToString(u)
	}
	for _, path := range []string{os.TempDir(), os.Getenv("USERPROFILE")} {
		if path != "" {
			msg = strings.ReplaceAll(msg, path, "<private>")
		}
	}
	return msg
}
