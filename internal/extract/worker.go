// Package extract confines untrusted file decoders to a disposable worker.
package extract

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/childproc"
	"io"
	"os"
	"runtime/debug"
	"time"
	"unicode/utf8"
)

//go:embed pdf.LICENSE
var License string

const maxOutput = 4 << 20

type result struct{ Text, State string }

var invalid = errors.New("unsupported, encrypted, damaged or over-budget file")
var ErrIsolation = errors.New("document sandbox unavailable")

func init() {
	if len(os.Args) == 3 && os.Args[1] == "--codesk-parse" {
		if restrict() != nil {
			os.Exit(70)
		}
		debug.SetMemoryLimit(448 << 20)
		data, e := io.ReadAll(io.LimitReader(os.Stdin, (100<<20)+1))
		if e != nil || len(data) > 100<<20 {
			os.Exit(65)
		}
		v, e := parse(os.Args[2], data)
		if e != nil || len(v.Text) > maxOutput || !utf8.ValidString(v.Text) || json.NewEncoder(os.Stdout).Encode(v) != nil {
			os.Exit(65)
		}
		os.Exit(0)
	}
}

type output struct{ bytes.Buffer }

func (o *output) Write(p []byte) (int, error) {
	if len(p)+o.Len() > maxOutput*6+1024 {
		return 0, invalid
	}
	return o.Buffer.Write(p)
}
func Run(ctx context.Context, ext string, b []byte) (string, string, error) {
	exe, e := os.Executable()
	if e != nil {
		return "", "", e
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := childproc.CommandContext(ctx, exe, "--codesk-parse", ext)
	cmd.Env = []string{"GOMAXPROCS=1", "GOMEMLIMIT=448MiB", "GORACE=atexit_sleep_ms=0"}
	cmd.Dir = os.TempDir()
	cmd.Stdin = bytes.NewReader(b)
	var out output
	cmd.Stdout = &out
	if e = cmd.Run(); e != nil {
		if ctx.Err() != nil {
			return "", "", ctx.Err()
		}
		if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 70 {
			return "", "", ErrIsolation
		}
		return "", "", errors.Join(invalid, e)
	}
	var r result
	if json.Unmarshal(out.Bytes(), &r) != nil || len(r.Text) > maxOutput || r.State != "ready" && r.State != "pending_vision" && r.State != "low_confidence" {
		return "", "", invalid
	}
	return r.Text, r.State, nil
}
