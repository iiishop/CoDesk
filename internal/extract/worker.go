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

const ready = "CODESK-PARSER-1\n"
const maxOutput = 4 << 20

type result struct{ Text, State string }

var invalid = errors.New("unsupported, encrypted, damaged or over-budget file")
var ErrIsolation = errors.New("document sandbox unavailable")

func init() {
	if len(os.Args) == 3 && os.Args[1] == "--codesk-parse" {
		if restrict() != nil {
			os.Exit(70)
		}
		if _, e := io.WriteString(os.Stdout, ready); e != nil {
			os.Exit(70)
		}
		debug.SetMemoryLimit(448 << 20)
		data, e := io.ReadAll(io.LimitReader(os.Stdin, (100<<20)+1))
		if e != nil || len(data) > 100<<20 {
			os.Exit(65)
		}
		v, e := parse(os.Args[2], data)
		if e != nil || len(v.Text) > maxOutput || !utf8.ValidString(v.Text) {
			os.Exit(65)
		}
		payload, e := json.Marshal(v)
		if e != nil || len(payload) > maxOutput {
			os.Exit(70)
		}
		if _, e = os.Stdout.Write(payload); e != nil {
			os.Exit(70)
		}
		os.Exit(0)
	}
}

func Run(ctx context.Context, ext string, b []byte) (string, string, error) {
	exe, e := os.Executable()
	if e != nil {
		return "", "", errors.Join(ErrIsolation, e)
	}
	return run(ctx, exe, ext, b)
}
func run(ctx context.Context, exe, ext string, b []byte) (string, string, error) {
	if len(b) > 100<<20 {
		return "", "", ErrIsolation
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var raw []byte
	err := childproc.Isolated(ctx, exe, []string{"--codesk-parse", ext}, func(p childproc.Pipes) error {
		marker := make([]byte, len(ready))
		if _, e := io.ReadFull(p.Output, marker); e != nil || string(marker) != ready {
			return errors.Join(ErrIsolation, e, p.Input.Close())
		}
		_, e := io.Copy(p.Input, bytes.NewReader(b))
		if e = errors.Join(e, p.Input.Close()); e != nil {
			return e
		}
		raw, e = io.ReadAll(io.LimitReader(p.Output, maxOutput+1))
		if len(raw) > maxOutput {
			return ErrIsolation
		}
		return e
	})
	if err != nil {
		return "", "", errors.Join(ErrIsolation, ctx.Err(), err)
	}
	var r result
	if !utf8.Valid(raw) || json.Unmarshal(raw, &r) != nil || r.State != "ready" && r.State != "pending_vision" && r.State != "low_confidence" {
		return "", "", ErrIsolation
	}
	return r.Text, r.State, nil
}
