package childproc

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	userenv       = windows.NewLazySystemDLL("userenv.dll")
	createProfile = userenv.NewProc("CreateAppContainerProfile")
	deleteProfile = userenv.NewProc("DeleteAppContainerProfile")
	inJob         = windows.NewLazySystemDLL("kernel32.dll").NewProc("IsProcessInJob")
)

type securityCapabilities struct {
	sid             *windows.SID
	capabilities    *windows.SIDAndAttributes
	count, reserved uint32
}

func checkToken(process, job windows.Handle, want *windows.SID) (err error) {
	var token windows.Token
	if e := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); e != nil {
		return e
	}
	defer func() { err = errors.Join(err, token.Close()) }()
	// TOKEN_INFORMATION_CLASS: TokenIsAppContainer, TokenCapabilities, TokenAppContainerSid.
	var flag, n uint32
	if e := windows.GetTokenInformation(token, 29, (*byte)(unsafe.Pointer(&flag)), 4, &n); e != nil {
		return e
	}
	if flag != 1 {
		return errors.New("not in AppContainer")
	}
	var data [512]uintptr
	ptr := (*byte)(unsafe.Pointer(&data[0]))
	if e := windows.GetTokenInformation(token, 30, ptr, uint32(unsafe.Sizeof(data)), &n); e != nil {
		return e
	}
	if *(*uint32)(unsafe.Pointer(ptr)) != 0 {
		return errors.New("unexpected capabilities")
	}
	if e := windows.GetTokenInformation(token, 31, ptr, uint32(unsafe.Sizeof(data)), &n); e != nil {
		return e
	}
	sid := *(**windows.SID)(unsafe.Pointer(ptr))
	if sid == nil || !sid.IsValid() || want != nil && !sid.Equals(want) {
		return errors.New("unexpected AppContainer SID")
	}
	runtime.KeepAlive(&data)
	var member int32
	ok, _, e := inJob.Call(uintptr(process), uintptr(job), uintptr(unsafe.Pointer(&member)))
	if ok == 0 {
		return e
	}
	if member != 1 {
		return errors.New("worker not in job")
	}
	return nil
}
func VerifyContainer() error { return checkToken(windows.CurrentProcess(), 0, nil) }

func copyWorker(exe, dir string, sid *windows.SID) (string, error) {
	user, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil {
		return "", e
	}
	// Only this new directory and its one child get the per-launch RX grant.
	sd, e := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;" + user.User.Sid.String() + ")(A;OICI;FA;;;SY)(A;OICI;FRFX;;;" + sid.String() + ")")
	if e != nil {
		return "", e
	}
	acl, _, e := sd.DACL()
	if e != nil {
		return "", e
	}
	if e = windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); e != nil {
		return "", e
	}
	src, e := os.Open(exe)
	if e != nil {
		return "", e
	}
	path := filepath.Join(dir, "parser.exe")
	dst, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
	if e != nil {
		return "", errors.Join(e, src.Close())
	}
	_, e = io.Copy(dst, src)
	if e = errors.Join(e, dst.Close(), src.Close()); e != nil {
		return "", e
	}
	return path, windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
}

func launch(ctx context.Context, exe string, args []string, child []*os.File, started func() error) error {
	return launchContainer(ctx, exe, args, child, windows.DETACHED_PROCESS, nil, func(windows.ProcessInformation) error { return started() })
}

// Both the production launcher and test controls use identical token, Job,
// handle and child-process restrictions. Only tests install a Job observer.
func launchContainer(ctx context.Context, exe string, args []string, child []*os.File, mode uint32, observe func(windows.Handle) error, started func(windows.ProcessInformation) error) (err error) {
	for _, proc := range []*windows.LazyProc{createProfile, deleteProfile, inJob} {
		if e := proc.Find(); e != nil {
			return e
		}
	}
	name := "codesk." + strings.ToLower(rand.Text())
	id, e := windows.UTF16PtrFromString(name)
	if e != nil {
		return e
	}
	var sid *windows.SID
	hr, _, _ := createProfile.Call(uintptr(unsafe.Pointer(id)), uintptr(unsafe.Pointer(id)), uintptr(unsafe.Pointer(id)), 0, 0, uintptr(unsafe.Pointer(&sid)))
	if int32(hr) < 0 {
		return fmt.Errorf("CreateAppContainerProfile: %#x", uint32(hr))
	}
	defer func() {
		hr, _, _ := deleteProfile.Call(uintptr(unsafe.Pointer(id)))
		if int32(hr) < 0 {
			err = errors.Join(err, fmt.Errorf("DeleteAppContainerProfile %s: %#x", name, uint32(hr)))
		}
	}()
	if sid == nil {
		return errors.New("missing AppContainer SID")
	}
	defer func() { err = errors.Join(err, windows.FreeSid(sid)) }()
	dir, e := os.MkdirTemp("", "codesk-worker-")
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	path, e := copyWorker(exe, dir, sid)
	if e != nil {
		return fmt.Errorf("stage worker: %w", e)
	}
	job, e := windows.CreateJobObject(nil, nil)
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, windows.CloseHandle(job)) }()
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS | windows.JOB_OBJECT_LIMIT_PROCESS_MEMORY | windows.JOB_OBJECT_LIMIT_PROCESS_TIME
	limits.BasicLimitInformation.ActiveProcessLimit = 1
	limits.BasicLimitInformation.PerProcessUserTimeLimit = 300000000
	limits.ProcessMemoryLimit = 512 << 20
	if _, e = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); e != nil {
		return fmt.Errorf("job limits: %w", e)
	}
	attrs, e := windows.NewProcThreadAttributeList(4)
	if e != nil {
		return e
	}
	defer attrs.Delete()
	handles := [3]windows.Handle{}
	for i, f := range child {
		handles[i] = windows.Handle(f.Fd())
		if e = windows.SetHandleInformation(handles[i], windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); e != nil {
			return e
		}
	}
	caps := securityCapabilities{sid: sid}
	policy := uint32(1)
	for _, a := range []struct {
		key   uintptr
		value unsafe.Pointer
		size  uintptr
	}{
		{0x20009, unsafe.Pointer(&caps), unsafe.Sizeof(caps)},
		{windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)},
		{0x2000d, unsafe.Pointer(&job), unsafe.Sizeof(job)},
		{0x2000e, unsafe.Pointer(&policy), unsafe.Sizeof(policy)},
	} {
		if e = attrs.Update(a.key, a.value, a.size); e != nil {
			return fmt.Errorf("process attribute %#x: %w", a.key, e)
		}
	}
	var si windows.StartupInfoEx
	si.Cb = uint32(unsafe.Sizeof(si))
	si.ProcThreadAttributeList = attrs.List()
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput, si.StdOutput, si.StdErr = handles[0], handles[1], handles[2]
	app, e := windows.UTF16PtrFromString(path)
	if e != nil {
		return e
	}
	cwd, e := windows.UTF16PtrFromString(dir)
	if e != nil {
		return e
	}
	line, e := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{path}, args...)))
	if e != nil {
		return e
	}
	win, e := windows.GetWindowsDirectory()
	if e != nil {
		return e
	}
	// CreateProcess builds a package environment from these known folders.
	// Do not inherit the parent's PATH, credentials or temporary directory.
	local, e := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if e != nil {
		return e
	}
	roaming, e := windows.KnownFolderPath(windows.FOLDERID_RoamingAppData, 0)
	if e != nil {
		return e
	}
	home, e := windows.KnownFolderPath(windows.FOLDERID_Profile, 0)
	if e != nil {
		return e
	}
	private := filepath.Join(local, "Packages", name, "AC", "Temp")
	vars := append(environment, "SystemRoot="+win, "windir="+win, "LOCALAPPDATA="+local, "APPDATA="+roaming, "USERPROFILE="+home, "TEMP="+private, "TMP="+private)
	sort.Slice(vars, func(i, j int) bool { return strings.ToUpper(vars[i]) < strings.ToUpper(vars[j]) })
	var env []uint16
	for _, v := range vars {
		s, e := windows.UTF16FromString(v)
		if e != nil {
			return e
		}
		env = append(env, s...)
	}
	env = append(env, 0)
	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT | mode | windows.CREATE_UNICODE_ENVIRONMENT | windows.CREATE_SUSPENDED)
	if e = ctx.Err(); e != nil {
		return e
	}
	e = windows.CreateProcess(app, line, nil, nil, true, flags, &env[0], cwd, &si.StartupInfo, &pi)
	runtime.KeepAlive(attrs)
	runtime.KeepAlive(child)
	if e != nil {
		return fmt.Errorf("CreateProcess AppContainer: %w", e)
	}
	defer func() { err = errors.Join(err, windows.CloseHandle(pi.Thread), windows.CloseHandle(pi.Process)) }()
	var session uint32
	sessionErr := windows.ProcessIdToSessionId(pi.ProcessId, &session)
	if e = checkToken(pi.Process, job, sid); e == nil {
		_, e = windows.ResumeThread(pi.Thread)
	}
	if e != nil {
		kill := windows.TerminateJobObject(job, 70)
		_, wait := windows.WaitForSingleObject(pi.Process, 5000)
		return errors.Join(fmt.Errorf("verify/resume AppContainer: %w", e), kill, wait)
	}
	done := make(chan struct{})
	killed := make(chan error, 1)
	go func() {
		select {
		case <-ctx.Done():
			killed <- windows.TerminateJobObject(job, 70)
		case <-done:
			killed <- nil
		}
	}()
	err = started(pi)
	state, e := windows.WaitForSingleObject(pi.Process, windows.INFINITE)
	close(done)
	err = errors.Join(err, e, <-killed)
	if state != windows.WAIT_OBJECT_0 {
		return errors.Join(err, errors.New("worker wait failed"))
	}
	var code uint32
	if e = windows.GetExitCodeProcess(pi.Process, &code); e != nil {
		return errors.Join(err, e)
	}
	if code != 0 {
		var stats windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		statsErr := windows.QueryInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&stats)), uint32(unsafe.Sizeof(stats)), nil)
		return errors.Join(err, fmt.Errorf("worker status %#x (child session %d, verified container and job, PeakProcessMemoryUsed=%d)", code, session, stats.PeakProcessMemoryUsed), sessionErr, statsErr)
	}
	return err
}
