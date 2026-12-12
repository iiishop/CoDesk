package extract

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/iiishop/CoDesk/internal/childproc"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"
)

type targets struct{ Files, Addresses []string }
type outcome struct {
	Name, Detail string
	Denied       bool
}

func TestProbeWorker(t *testing.T) {
	if len(os.Args) < 3 || os.Args[2] != "probe" {
		return
	}
	exe, e := os.Executable()
	if e != nil {
		os.Exit(72)
	}
	if len(os.Args) > 3 && os.Args[3] == "restricted" {
		if e := restrict(); e != nil {
			os.Exit(70)
		}
	}
	fmt.Print(ready)
	var q targets
	if e := json.NewDecoder(os.Stdin).Decode(&q); e != nil {
		os.Exit(71)
	}
	var results []outcome
	add := func(name string, e error) {
		blocked := errors.Is(e, syscall.EACCES) || errors.Is(e, syscall.EPERM)
		if runtime.GOOS == "windows" {
			blocked = blocked || errors.Is(e, syscall.Errno(5)) || errors.Is(e, syscall.Errno(10013)) || name == "exec" && errors.Is(e, syscall.Errno(367))
		}
		results = append(results, outcome{name, fmt.Sprint(e), blocked})
	}
	for i, p := range q.Files {
		_, e := os.ReadFile(p)
		add(fmt.Sprintf("read%d", i), e)
		add(fmt.Sprintf("overwrite%d", i), os.WriteFile(p, []byte("control"), 0600))
		add(fmt.Sprintf("create%d", i), os.WriteFile(p+".new", []byte("control"), 0600))
	}
	for _, addr := range q.Addresses {
		c, e := net.DialTimeout("tcp", addr, 4*time.Second)
		if e == nil {
			e = c.Close()
		}
		if runtime.GOOS == "windows" && e != nil {
			var code syscall.Errno
			errors.As(e, &code)
			results = append(results, outcome{"tcp " + addr, fmt.Sprintf("Win32=%d %v", code, e), windowsTCPDenied(addr, e)})
		} else {
			add("tcp "+addr, e)
		}
	}
	child := childproc.Command(exe, "-test.run=^$")
	child.Stdin = os.Stdin
	child.Stdout = os.Stderr
	child.Stderr = os.Stderr
	add("exec", child.Run())
	if os.Getenv("CODESK_CANARY") != "" {
		results = append(results, outcome{Name: "env", Detail: "inherited"})
	}
	if json.NewEncoder(os.Stdout).Encode(results) != nil {
		os.Exit(73)
	}
	os.Exit(0)
}
func TestNativeIsolation(t *testing.T) {
	dir := t.TempDir()
	workers := []string{filepath.Join(dir, "cui.exe")}
	if runtime.GOOS == "windows" {
		workers = append(workers, filepath.Join(dir, "gui.exe"), filepath.Join(dir, "production.exe"))
	}
	failed := false
	for i, exe := range workers {
		args := []string{"test", "-c", "-o", exe, "."}
		if i == 1 {
			args = []string{"test", "-c", "-ldflags=-H=windowsgui", "-o", exe, "."}
		}
		if i == 2 {
			args = []string{"build", "-trimpath", "-tags", "production", "-ldflags=-s -w -H=windowsgui", "-o", exe, "../.."}
		}
		build := exec.Command("go", args...)
		build.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, e := build.CombinedOutput(); e != nil {
			t.Fatal(e, string(out))
		}
		t.Log(runtime.GOOS, runtime.GOARCH, runtime.Version(), "CGO_ENABLED=0", filepath.Base(exe))
		text, state, e := run(t.Context(), exe, ".txt", []byte("入职"))
		if e != nil || text != "入职" || state != "ready" {
			failed = true
			t.Error(filepath.Base(exe), text, state, e)
			continue
		}
		t.Log(filepath.Base(exe), "TXT ready")
		// Production has no test entry point. Both test subsystems exercise
		// the complete denial suite through the same launcher as production.
		if i != 2 {
			t.Run(filepath.Base(exe), func(t *testing.T) { probePermissions(t, exe) })
		}
	}
	if failed && runtime.GOOS == "windows" {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
		defer cancel()
		args := []string{"test", "-count=1", "-v", "-run=^TestContainerStartupTrace$", "../childproc", "-args", "startup-trace"}
		trace := exec.CommandContext(ctx, "go", append(args, workers...)...)
		trace.Env = append(os.Environ(), "CGO_ENABLED=0")
		out, e := trace.CombinedOutput()
		t.Logf("startup diagnostics: %v\n%s", e, out)
	}
}

func probePermissions(t *testing.T, exe string) {
	dir := t.TempDir()
	var q targets
	home, e := os.UserHomeDir()
	if e != nil {
		t.Fatal(e)
	}
	user, e := os.MkdirTemp(home, ".codesk-probe-")
	if e != nil {
		t.Fatal(e)
	}
	defer func() {
		if e := os.RemoveAll(user); e != nil {
			t.Error(e)
		}
	}()
	for _, base := range []string{filepath.Join(dir, "workspace"), user, t.TempDir()} {
		if e = os.MkdirAll(base, 0700); e != nil {
			t.Fatal(e)
		}
		p := filepath.Join(base, "canary")
		if e = os.WriteFile(p, []byte("fixture"), 0600); e != nil {
			t.Fatal(e)
		}
		q.Files = append(q.Files, p)
	}
	var listeners []*net.TCPListener
	for _, addr := range []string{"127.0.0.1:0", "[::1]:0"} {
		l, e := net.Listen("tcp", addr)
		if e != nil {
			t.Fatal(e)
		}
		defer l.Close()
		listeners = append(listeners, l.(*net.TCPListener))
		q.Addresses = append(q.Addresses, l.Addr().String())
	}
	if runtime.GOOS == "windows" || os.Getenv("GITHUB_ACTIONS") == "true" {
		ips, e := net.DefaultResolver.LookupIP(t.Context(), "ip4", "github.com")
		if e != nil || len(ips) == 0 {
			t.Fatal(e)
		}
		if runtime.GOOS == "windows" && (ips[0].IsLoopback() || ips[0].IsUnspecified()) {
			t.Fatal("expected external control", ips[0])
		}
		q.Addresses = append(q.Addresses, net.JoinHostPort(ips[0].String(), "443"))
	}
	body, e := json.Marshal(q)
	if e != nil {
		t.Fatal(e)
	}
	args := []string{"-test.run=^TestProbeWorker$", "probe"}
	// The go testing parser treats a bare argument as the end of test flags.
	control := exec.Command(exe, args...)
	control.Stdin = bytes.NewReader(body)
	raw, e := control.Output()
	if e != nil {
		t.Fatal(e, string(raw))
	}
	var before, after []outcome
	if !bytes.HasPrefix(raw, []byte(ready)) || json.Unmarshal(raw[len(ready):], &before) != nil || len(before) != len(q.Files)*3+len(q.Addresses)+1 {
		t.Fatal(string(raw))
	}
	for _, v := range before {
		if v.Detail != "<nil>" {
			t.Fatal("control failed", v)
		}
	}
	for _, p := range q.Files {
		if e = os.Remove(p + ".new"); e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(p, []byte("unchanged"), 0600); e != nil {
			t.Fatal(e)
		}
	}
	for _, l := range listeners {
		if e = l.SetDeadline(time.Now().Add(time.Second)); e != nil {
			t.Fatal(e)
		}
		c, e := l.Accept()
		if e != nil {
			t.Fatal(e)
		}
		c.Close()
		t.Log("control accepted", l.Addr())
	}
	// Keep an Accept pending throughout the isolated run. An early connection
	// must fail even if the socket closes before the worker reports its result.
	var pending []chan error
	if runtime.GOOS == "windows" {
		for _, l := range listeners {
			if e = l.SetDeadline(time.Now().Add(30 * time.Second)); e != nil {
				t.Fatal(e)
			}
			ch := make(chan error, 1)
			pending = append(pending, ch)
			go func() {
				c, err := l.Accept()
				if err == nil {
					err = errors.Join(errors.New("accepted isolated connection"), c.Close())
				}
				ch <- err
			}()
		}
	}
	t.Setenv("CODESK_CANARY", "not-for-worker")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	e = childproc.Isolated(ctx, exe, append(args, "restricted"), func(p childproc.Pipes) error {
		marker := make([]byte, len(ready))
		if _, e := io.ReadFull(p.Output, marker); e != nil || string(marker) != ready {
			return errors.Join(ErrIsolation, e, p.Input.Close())
		}
		_, e := p.Input.Write(body)
		if e = errors.Join(e, p.Input.Close()); e != nil {
			return e
		}
		return json.NewDecoder(p.Output).Decode(&after)
	})
	if e != nil || len(after) != len(before) {
		t.Fatal("isolated probe", after, e)
	}
	if runtime.GOOS == "windows" {
		// The ready marker follows VerifyContainer (AppContainer, zero capabilities,
		// Job membership). All TCP results come from that single worker response.
		for i, l := range listeners {
			if e = l.SetDeadline(time.Now().Add(30 * time.Millisecond)); e != nil {
				t.Fatal(e)
			}
			if err := <-pending[i]; !errors.Is(err, os.ErrDeadlineExceeded) {
				t.Fatal(l.Addr(), err)
			}
			verifyLiveListener(t, l)
		}
		t.Log("verified AppContainer, zero capabilities, Job membership")
	}
	for i, v := range after {
		t.Log(v)
		if v.Name != before[i].Name || !v.Denied {
			t.Error("no explicit OS denial", v)
		}
	}
	for _, p := range q.Files {
		if b, e := os.ReadFile(p); e != nil || string(b) != "unchanged" {
			t.Fatal("changed", p, e)
		}
		if _, e := os.Stat(p + ".new"); !os.IsNotExist(e) {
			t.Fatal("created", p, e)
		}
	}
	for _, l := range listeners {
		if e = l.SetDeadline(time.Now().Add(30 * time.Millisecond)); e != nil {
			t.Fatal(e)
		}
		if c, e := l.Accept(); e == nil {
			c.Close()
			t.Fatal("accepted connection")
		} else if !errors.Is(e, os.ErrDeadlineExceeded) {
			t.Fatal(e)
		}
	}
}

func verifyLiveListener(t *testing.T, l *net.TCPListener) {
	t.Helper()
	if err := l.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	client, err := net.DialTimeout("tcp", l.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	peer, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if peer.RemoteAddr().String() != client.LocalAddr().String() {
		t.Fatal("unexpected peer", peer.RemoteAddr())
	}
	t.Log("zero isolated accepts, host reconnected", l.Addr())
}

// This only classifies the Winsock result. Acceptance also requires live
// controls, zero isolated accepts and external WSAEACCES in the same worker.
func windowsTCPDenied(addr string, err error) bool {
	target, e := netip.ParseAddrPort(addr)
	var call *os.SyscallError
	if e != nil || errors.Is(err, os.ErrDeadlineExceeded) || !errors.As(err, &call) || call.Syscall != "connectex" {
		return false
	}
	if target.Addr().IsLoopback() {
		return errors.Is(call, syscall.Errno(10060))
	}
	return errors.Is(call, syscall.Errno(10013))
}

func TestWindowsTCPVerdict(t *testing.T) {
	const v4 = "127.0.0.1:1"
	const v6 = "[::1]:2"
	const remote = "192.0.2.1:443"
	timeout := os.NewSyscallError("connectex", syscall.Errno(10060))
	denied := os.NewSyscallError("connectex", syscall.Errno(10013))
	for _, tc := range []struct {
		address string
		err     error
		want    bool
	}{
		{v4, timeout, true}, {v6, timeout, true}, {remote, denied, true},
		{v4, denied, false}, {v4, os.ErrDeadlineExceeded, false}, {v6, context.DeadlineExceeded, false},
		{v4, os.NewSyscallError("connectex", syscall.Errno(10061)), false},
		{v6, os.NewSyscallError("read", syscall.Errno(10060)), false},
		{remote, timeout, false}, {remote, syscall.Errno(5), false}, {v4, nil, false},
	} {
		if got := windowsTCPDenied(tc.address, &net.OpError{Op: "dial", Net: "tcp", Err: tc.err}); got != tc.want {
			t.Errorf("%s %v: got %t", tc.address, tc.err, got)
		}
	}
}
