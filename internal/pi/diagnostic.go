package pi

import (
	"fmt"
	"strings"
)

// Only the exec stderr copier writes. Read once after Wait has joined it.
// Never forward free-form text: it may contain model credentials, prompts,
// proxy URLs, or even a partial secret across the ring boundary.
type stderrTail struct {
	data [4096]byte
	next int
	full bool
}

func (r *stderrTail) Write(p []byte) (int, error) {
	n := len(p)
	if n >= len(r.data) {
		p = p[n-len(r.data):]
	}
	for len(p) > 0 {
		k := copy(r.data[r.next:], p)
		p = p[k:]
		r.next += k
		if r.next == len(r.data) {
			r.next = 0
			r.full = true
		}
	}
	return n, nil
}
func (r *stderrTail) summary() string {
	if !r.full && r.next == 0 {
		return "no stderr"
	}
	tail := string(r.data[:r.next])
	if r.full {
		tail = string(r.data[r.next:]) + tail
	}
	for _, code := range []string{
		"ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED",
		"ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_URL", "ERR_DLOPEN_FAILED",
		"EACCES", "EPERM", "ENOENT", "ENOSPC", "ENOMEM",
		"SyntaxError", "ReferenceError", "TypeError", "RangeError", "heap out of memory", "FATAL ERROR",
	} {
		if strings.Contains(tail, code) {
			return code
		}
	}
	return "unclassified Node error (details redacted)"
}

func (b *Bridge) Diagnostic() string {
	if b.Alive() {
		return ""
	}
	return fmt.Sprintf("Pi exited (code %d), stderr: %s", b.cmd.ProcessState.ExitCode(), b.stderr.summary())
}
