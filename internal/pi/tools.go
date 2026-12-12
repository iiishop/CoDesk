package pi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

type ToolHandler func(context.Context, string, json.RawMessage) (any, error)
type toolRun struct {
	ctx                     context.Context
	stop                    context.CancelCauseFunc
	task, session           string
	model                   ModelConfig
	check                   func() bool
	call                    ToolHandler
	seen                    map[string]bool
	turns, spent, requested int
}

var errDenied = errors.New("Agent capability denied")
var errBudget = errors.New("Agent budget exceeded")

// Each run owns a disposable host and a serial callback reader. Only Go knows
// the configured endpoint and credential. Cancellation also closes HTTP calls.
func (b *Bridge) Tools(parent context.Context, task string, model ModelConfig, p Prompt, check func() bool, call ToolHandler) (answer string, err error) {
	if task == "" || !b.Alive() || !check() {
		return "", ErrStaleRevision
	}
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	b.mu.Lock()
	if b.workers >= 4 {
		b.mu.Unlock()
		return "", errors.New("personal agent is busy")
	}
	b.workers++
	b.mu.Unlock()
	defer func() { b.mu.Lock(); b.workers--; b.mu.Unlock() }()
	dir, e := os.MkdirTemp(b.cmd.Dir, "tools-")
	if e != nil {
		return "", e
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	w := &toolRun{ctx: ctx, stop: stop, task: task, session: rand.Text(), model: model, check: check, call: call, seen: map[string]bool{}}
	host, e := start(ctx, b.cmd.Path, b.cmd.Args[1], dir, w)
	if e != nil {
		return "", e
	}
	defer host.Close()
	ref := host.reference(w.session, 1)
	ref.Task = task
	ref.Prompt = &p
	err = host.call(ctx, "tools.run.v1", &ref, &answer, nil)
	if cause := context.Cause(ctx); cause != nil {
		return "", cause
	}
	if err == nil && (!check() || !b.Alive()) {
		return "", ErrStaleRevision
	}
	return
}

func (w *toolRun) respond(b *Bridge, f frame) error {
	p := f.Params
	if p == nil || p.Session != w.session || p.Epoch != b.epoch || p.Revision != 1 || p.Task != w.task || w.ctx.Err() != nil || !w.check() {
		return ErrStaleRevision
	}
	var result any
	var err error
	switch f.Method {
	case "revision.check":
		result = true
	case "model.request":
		result, err = w.request(p.Args)
	case "tool.call":
		if len(w.seen) >= 12 {
			return errBudget
		}
		if p.CallID == "" || len(p.CallID) > 128 || w.seen[p.CallID] || len(p.Args) > 16384 {
			return errDenied
		}
		w.seen[p.CallID] = true
		switch p.Name {
		case "codesk_search", "codesk_read", "codesk_stage":
		default:
			return errDenied
		}
		ctx, cancel := context.WithTimeout(w.ctx, 5*time.Second)
		defer cancel()
		done := context.AfterFunc(ctx, func() { w.stop(ctx.Err()) })
		result, err = w.call(ctx, p.Name, p.Args)
		if !done() || ctx.Err() != nil {
			return context.DeadlineExceeded
		}
	default:
		return errDenied
	}
	if err != nil {
		return err
	}
	if !w.check() {
		return ErrStaleRevision
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return b.send(w.ctx, frame{ID: f.ID, Result: raw}, nil)
}

// Reserve UTF-8 bytes plus chat framing and maximum output before every
// dispatch, including retries. Fail closed on missing or inconsistent usage.
func (w *toolRun) request(raw []byte) (string, error) {
	var q struct {
		Model    string
		Max      int `json:"max_tokens"`
		Stream   bool
		Messages []json.RawMessage
	}
	if json.Unmarshal(raw, &q) != nil || !q.Stream || q.Model != "codesk" || q.Max != 2048 {
		return "", errDenied
	}
	reserve := len(raw) + 512 + 32*len(q.Messages) + q.Max
	if w.turns >= 8 || reserve > 32000-w.spent {
		return "", errBudget
	}
	w.turns++
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", errDenied
	}
	payload["model"], _ = json.Marshal(w.model.Model)
	payload["stream_options"] = json.RawMessage(`{"include_usage":true}`)
	body, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(w.ctx, "POST", strings.TrimRight(w.model.BaseURL, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", errDenied
	}
	req.Header.Set("Authorization", "Bearer "+w.model.APIKey)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if !w.check() {
		return "", ErrStaleRevision
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", errors.New("model delivery unknown")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", errors.New("model request rejected")
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if err != nil || len(data) >= 128<<10 || bytes.Contains(data, []byte(w.model.APIKey)) {
		return "", errDenied
	}
	total := 0
	calls := map[int]bool{}
	for line := range strings.SplitSeq(string(data), "\n") {
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		d := strings.TrimSpace(line[5:])
		if d == "[DONE]" {
			continue
		}
		var part struct {
			Choices []struct {
				Delta struct {
					Calls []struct{ Index int } `json:"tool_calls"`
				}
			}
			Usage *struct {
				Input  int `json:"prompt_tokens"`
				Output int `json:"completion_tokens"`
				Total  int `json:"total_tokens"`
			}
		}
		if json.Unmarshal([]byte(d), &part) != nil {
			return "", errDenied
		}
		if len(part.Choices) > 1 {
			return "", errDenied
		}
		for _, choice := range part.Choices {
			for _, call := range choice.Delta.Calls {
				if call.Index < 0 || call.Index >= 12 {
					return "", errBudget
				}
				calls[call.Index] = true
			}
		}
		if u := part.Usage; u != nil {
			if u.Input < 1 || u.Input > reserve-q.Max || u.Output < 1 || u.Output > q.Max || u.Total != u.Input+u.Output {
				return "", errBudget
			}
			total = max(total, u.Total)
		}
	}
	if total == 0 {
		return "", errors.New("model token usage unavailable")
	}
	// Count requests even when the SDK rejects invalid arguments before execute.
	w.requested = max(w.requested, len(w.seen)) + len(calls)
	if w.requested > 12 {
		return "", errBudget
	}
	w.spent += total
	return string(data), nil
}
