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

// Keep the cause for local diagnostics without exposing paths, exit codes or
// worker output in Wails errors and per-file receipts.
type workerFailure struct{ message, cause error }

func (e workerFailure) Error() string   { return e.message.Error() }
func (e workerFailure) Unwrap() []error { return []error{e.message, e.cause} }

var invalid = errors.New("unsupported, encrypted, damaged or over-budget file")
var ErrIsolation = errors.New("无法启动文档隔离环境，请重启应用并检查系统安全设置后重试")
var errWorker = errors.New("文档解析进程异常，请重试或重启应用")
var errEncoding = errors.New("无法识别文本编码，请另存为 UTF-8 后重试")
var errUTF16 = errors.New("UTF-16 文本不完整，请检查原文并另存为 UTF-8 后重试")
var errNUL = errors.New("文本含空字符，请检查编码并移除空字符，另存为 UTF-8 后重试")
var errLimit = errors.New("解析结果超过 4 MiB（含传输编码），请拆分文件后重试")

// Only fixed codes cross the worker boundary, never parser diagnostics.
var problems = map[string]error{
	"encoding": errEncoding, "utf16": errUTF16, "nul": errNUL, "limit": errLimit,
	"format": errors.New("无法解析文件，请检查格式、加密状态和文件完整性，或拆分后重试"),
}

func encodeResult(v result, err error) ([]byte, error) {
	if err != nil || !utf8.ValidString(v.Text) {
		v = result{State: "format"}
		for code, problem := range problems {
			if err == problem {
				v.State = code
				break
			}
		}
	}
	if len(v.Text) <= maxOutput {
		payload, e := json.Marshal(v)
		if e != nil || len(payload) <= maxOutput {
			return payload, e
		}
	}
	return json.Marshal(result{State: "limit"})
}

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
		payload, e := encodeResult(v, e)
		if e != nil {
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
		return "", "", workerFailure{ErrIsolation, e}
	}
	return run(ctx, exe, ext, b)
}
func run(ctx context.Context, exe, ext string, b []byte) (string, string, error) {
	if len(b) > 100<<20 {
		return "", "", errors.New("原件超过 100 MiB，请拆分文件后重试")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var raw []byte
	var started bool
	err := childproc.Isolated(ctx, exe, []string{"--codesk-parse", ext}, func(p childproc.Pipes) error {
		marker := make([]byte, len(ready))
		if _, e := io.ReadFull(p.Output, marker); e != nil || string(marker) != ready {
			return errors.Join(ErrIsolation, e, p.Input.Close())
		}
		started = true
		_, e := io.Copy(p.Input, bytes.NewReader(b))
		if e = errors.Join(e, p.Input.Close()); e != nil {
			return e
		}
		raw, e = io.ReadAll(io.LimitReader(p.Output, maxOutput+1))
		if len(raw) > maxOutput {
			return errWorker
		}
		return e
	})
	if err != nil {
		message := ErrIsolation
		if started {
			message = errWorker
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = errors.New("文档解析超时，请拆分文件后重试")
		}
		return "", "", workerFailure{message, errors.Join(ctx.Err(), err)}
	}
	var r result
	if !utf8.Valid(raw) || json.Unmarshal(raw, &r) != nil {
		return "", "", errWorker
	}
	if problem := problems[r.State]; problem != nil && r.Text == "" {
		return "", "", problem
	}
	if r.State != "ready" && r.State != "pending_vision" && r.State != "low_confidence" {
		return "", "", errWorker
	}
	return r.Text, r.State, nil
}
