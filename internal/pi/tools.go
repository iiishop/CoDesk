package pi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

type ToolHandler func(context.Context, string, json.RawMessage) (any, error)
type ChatCapabilities struct {
	Purpose string `json:"purpose"`
	Lookup  bool   `json:"lookup"`
	Stage   bool   `json:"stage"`
}
type toolRun struct {
	caps                    *ChatCapabilities
	privateChat             bool
	ctx                     context.Context
	stop                    context.CancelCauseFunc
	task, session           string
	model                   ModelConfig
	check                   func() bool
	call                    ToolHandler
	seen                    map[string]bool
	turns, spent, requested int
}

var errDenied = errors.New("capability_denied")
var errBudget = errors.New("budget_exceeded")

func (b *Bridge) Tools(parent context.Context, task string, model ModelConfig, p Prompt, check func() bool, call ToolHandler) (answer string, err error) {
	return b.tools(parent, task, model, p, check, call, nil)
}

// ChatTools exposes a request for a future authorized lookup instead of
// the document reader. Neither tool can reach the other surface.
func (b *Bridge) ChatTools(parent context.Context, task string, model ModelConfig, p Prompt, caps ChatCapabilities, check func() bool, call ToolHandler) (answer string, err error) {
	if caps.Purpose != "private" && caps.Purpose != "selected" || caps.Stage && caps.Purpose == "selected" {
		return "", errDenied
	}
	return b.tools(parent, task, model, p, check, call, &caps)
}

// Each run owns a disposable host and a serial callback reader. Only Go knows
// the configured endpoint and credential. Cancellation also closes HTTP calls.
func (b *Bridge) tools(parent context.Context, task string, model ModelConfig, p Prompt, check func() bool, call ToolHandler, caps *ChatCapabilities) (answer string, err error) {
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
	w := &toolRun{caps: caps, privateChat: caps != nil, ctx: ctx, stop: stop, task: task, session: rand.Text(), model: model, check: check, call: call, seen: map[string]bool{}}
	host, e := start(ctx, b.cmd.Path, b.cmd.Args[1], dir, w)
	if e != nil {
		return "", e
	}
	defer host.Close()
	ref := host.reference(w.session, 1)
	ref.PrivateChat = caps != nil
	ref.Capabilities = caps
	ref.Task = task
	ref.Prompt = &p
	err = host.call(ctx, "tools.run.v1", &ref, &answer, nil)
	if cause := context.Cause(ctx); cause != nil {
		return "", cause
	}
	if err == nil && model.APIKey != "" && strings.Contains(answer, model.APIKey) {
		return "", errLeak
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
		var stream string
		stream, err = w.request(p.Args)
		// JSON encodes bytes as base64, bounding expansion even for heavily escaped frames.
		result = []byte(stream)
	case "tool.call":
		if len(w.seen) >= 12 {
			return errBudget
		}
		if len(p.Args) > 16384 {
			return errBudget
		}
		if p.CallID == "" || len(p.CallID) > 128 || w.seen[p.CallID] {
			return errDenied
		}
		w.seen[p.CallID] = true
		if !w.allowedTool(p.Name) {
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
	return b.sendFrame(w.ctx, frame{ID: f.ID, Result: raw}, nil, f.Method == "model.request")
}

const toolBudget, toolMaxOutput = 32000, 2048

func toolReserve(size, messages int) int {
	return size + 512 + 32*messages + toolMaxOutput
}

// Reserve a shared allowance for tool schemas, framing and an optional
// supplied-text filter exchange. A lookup itself ends the tool turn.
// request enforces the actual cumulative budget before each dispatch.
func FitsLookup(p Prompt) bool {
	const overhead = 7552
	system, _ := json.Marshal(p.System)
	input, _ := json.Marshal(p.Input)
	return toolReserve(len(system)+len(input)+overhead, 4) <= toolBudget
}

// Reserve UTF-8 bytes plus chat framing and maximum output before every
// dispatch, including retries. Validate reported usage and estimate missing usage from payloads.
func (w *toolRun) request(raw []byte) (string, error) {
	var q struct {
		Model    string
		Max      int `json:"max_tokens"`
		Stream   bool
		Messages []json.RawMessage
	}
	if json.Unmarshal(raw, &q) != nil {
		return "", errors.New("invalid_model_request")
	}
	if !q.Stream || q.Model != "codesk" || q.Max != toolMaxOutput {
		return "", errDenied
	}
	reserve := toolReserve(len(raw), len(q.Messages))
	if w.turns >= 8 || reserve > toolBudget-w.spent {
		return "", errBudget
	}
	w.turns++
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", errors.New("invalid_model_request")
	}
	if err := w.limitTools(payload); err != nil {
		return "", err
	}
	payload["model"], _ = json.Marshal(w.model.Model)
	payload["stream_options"] = json.RawMessage(`{"include_usage":true}`)
	body, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(w.ctx, "POST", strings.TrimRight(w.model.BaseURL, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", errors.New("model_config_error")
	}
	req.Header.Set("Authorization", "Bearer "+w.model.APIKey)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if !w.check() {
		return "", ErrStaleRevision
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", errors.New("model_delivery_unknown")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("model_http_error: HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxStream+1))
	if err != nil {
		return "", errors.New("model_delivery_unknown")
	}
	if len(data) > maxStream {
		return "", errOutput
	}
	if !utf8.Valid(data) {
		return "", errSSE
	}
	if w.model.APIKey != "" && bytes.Contains(data, []byte(w.model.APIKey)) {
		return "", errLeak
	}
	return w.parseStream(string(data), reserve-q.Max, q.Max)
}

const maxStream = 1 << 20

var (
	errOutput = errors.New("model_output_limit")
	errSSE    = errors.New("sse_parse_error")
	errLeak   = errors.New("model_response_blocked")
)

func (w *toolRun) allowedTool(name string) bool {
	if c := w.caps; c != nil {
		switch name {
		case "codesk_search":
			return c.Purpose == "private"
		case "codesk_stage":
			return c.Stage
		case "codesk_lookup":
			return c.Lookup
		default:
			return false
		}
	}
	if name == "codesk_search" || name == "codesk_stage" {
		return true
	}
	if w.privateChat {
		return name == "codesk_lookup"
	}
	return name == "codesk_read"
}

type streamChunk struct {
	Choices []struct {
		Finish string `json:"finish_reason"`
		Delta  struct {
			Content   string
			Reasoning string `json:"reasoning_content"`
			Calls     []struct {
				Index    int
				Function struct{ Name, Arguments string }
			} `json:"tool_calls"`
		}
	}
	Usage *struct {
		Input  int `json:"prompt_tokens"`
		Output int `json:"completion_tokens"`
		Total  int `json:"total_tokens"`
	}
	Error json.RawMessage
}

// Forward only validated data events. Meter generated text, not the repeated
// JSON envelope, and check decoded fragments before the SDK sees the stream.
func (w *toolRun) parseStream(data string, input, maxOutput int) (string, error) {
	var stream, answer, reasoning strings.Builder
	calls := map[int]*strings.Builder{}
	fragments := []*strings.Builder{&answer, &reasoning}
	total := 0
	for line := range strings.SplitSeq(data, "\n") {
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		d := strings.TrimSpace(line[5:])
		if d == "" {
			continue
		}
		stream.WriteString("data:")
		stream.WriteString(d)
		stream.WriteString("\n\n")
		if d == "[DONE]" {
			break
		}
		var part streamChunk
		if json.Unmarshal([]byte(d), &part) != nil || len(part.Choices) > 1 || len(part.Error) > 0 && string(part.Error) != "null" {
			return "", errSSE
		}
		if u := part.Usage; u != nil {
			if u.Input < 1 || u.Input > input || u.Output < 1 || u.Output > maxOutput || u.Total != u.Input+u.Output {
				return "", errBudget
			}
			total = max(total, u.Total)
		}
		if len(part.Choices) == 0 && part.Usage == nil {
			return "", errSSE
		}
		for _, choice := range part.Choices {
			if choice.Finish == "length" {
				return "", errOutput
			}
			answer.WriteString(choice.Delta.Content)
			reasoning.WriteString(choice.Delta.Reasoning)
			for _, call := range choice.Delta.Calls {
				if call.Index < 0 || call.Index >= 12 {
					return "", errBudget
				}
				if name := call.Function.Name; name != "" && !w.allowedTool(name) {
					return "", errDenied
				}
				if calls[call.Index] == nil {
					calls[call.Index] = new(strings.Builder)
					fragments = append(fragments, calls[call.Index])
				}
				calls[call.Index].WriteString(call.Function.Arguments)
			}
		}
	}
	// Count requests even when the SDK rejects invalid arguments before execute.
	w.requested = max(w.requested, len(w.seen)) + len(calls)
	if w.requested > 12 {
		return "", errBudget
	}
	if answer.Len() == 0 && len(calls) == 0 {
		return "", errSSE
	}
	output := 0
	for _, v := range fragments {
		if key := w.model.APIKey; key != "" && strings.Contains(v.String(), key) {
			return "", errLeak
		}
		output += utf8.RuneCountInString(v.String())
	}
	if total == 0 {
		total = input + max(1, output)
		if total > toolBudget-w.spent {
			return "", errBudget
		}
	}
	w.spent += total
	return stream.String(), nil
}

// Enforce the same least-privilege contract at the HTTP boundary even if
// a worker advertises additional schemas. A callback is checked separately.
func (w *toolRun) limitTools(payload map[string]json.RawMessage) error {
	if w.caps == nil {
		return nil
	}
	var tools []map[string]any
	if raw, ok := payload["tools"]; ok && json.Unmarshal(raw, &tools) != nil {
		return errDenied
	}
	kept := tools[:0]
	for _, tool := range tools {
		fn, _ := tool["function"].(map[string]any)
		name, _ := fn["name"].(string)
		if !w.allowedTool(name) {
			continue
		}
		if name == "codesk_lookup" {
			params, _ := fn["parameters"].(map[string]any)
			props, _ := params["properties"].(map[string]any)
			if props == nil {
				return errDenied
			}
			props["purpose"] = map[string]any{"type": "string", "enum": []string{w.caps.Purpose}}
		}
		kept = append(kept, tool)
	}
	if len(kept) == 0 {
		delete(payload, "tools")
		delete(payload, "tool_choice")
		return nil
	}
	data, e := json.Marshal(kept)
	if e != nil {
		return e
	}
	payload["tools"] = data
	return nil
}
