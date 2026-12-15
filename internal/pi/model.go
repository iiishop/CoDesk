package pi

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image/png"
)

const maxFrame = 256 * 1024

type ModelConfig struct {
	BaseURL        string `json:"baseUrl"`
	Model          string `json:"model"`
	SupportsVision *bool  `json:"supportsVision,omitempty"`
	APIKey         string `json:"apiKey"`
}

// LookupOptions describes the options available to Pi on this turn.
// A nil value leaves the retrieval tool out of the session.
type LookupOptions struct {
	Purpose        string   `json:"purpose"`
	History        bool     `json:"history"`
	WorkspaceKinds []string `json:"workspaceKinds"`
	ProjectKinds   []string `json:"projectKinds"`
}

type Prompt struct {
	AnswerViews []string       `json:"answerViews,omitempty"`
	Lookup      *LookupOptions `json:"lookup,omitempty"`
	// Advertise personnel diagram arguments only on an eligible evidence page.
	// The tool handler independently verifies every proposal.
	RoleEvidence   bool   `json:"roleEvidence,omitempty"`
	RosterEvidence bool   `json:"rosterEvidence,omitempty"`
	System         string `json:"system"`
	Input          string `json:"input"`
}

type runAuthority struct {
	revision int64
	check    func() bool
}

func (b *Bridge) Epoch() string { return b.epoch }

func (b *Bridge) authorizeRun(ref *reference) bool {
	if ref == nil || ref.Epoch != b.epoch {
		return false
	}
	b.mu.Lock()
	a, ok := b.checks[ref.Session]
	b.mu.Unlock()
	return ok && ref.Revision == a.revision && a.check()
}

func (b *Bridge) TestModel(ctx context.Context, model ModelConfig) error {
	return b.call(ctx, "model.test", &reference{Model: &model}, nil, nil)
}

func (b *Bridge) Insight(ctx context.Context, run string, model ModelConfig, prompt Prompt, check func() bool) (string, error) {
	return b.generate(ctx, "insight.run.v1", run, 1, model, prompt, "", check)
}

func (b *Bridge) Generate(ctx context.Context, run string, revision int64, model ModelConfig, prompt Prompt, check func() bool) (string, error) {
	return b.generate(ctx, "model.run", run, revision, model, prompt, "", check)
}

func (b *Bridge) Vision(ctx context.Context, model string, override *bool) (bool, error) {
	var supported bool
	err := b.call(ctx, "canvas.vision.v1", &reference{Model: &ModelConfig{Model: model, SupportsVision: override}}, &supported, nil)
	return supported, err
}

// Canvas receives only a Go-encoded, explicitly released PNG. No file or URL capability.
func (b *Bridge) Canvas(ctx context.Context, run string, revision int64, model ModelConfig, prompt Prompt, crop string, check func() bool) (string, error) {
	if run == "" || revision < 1 || len(crop) > 1400000 || len(prompt.System)+len(prompt.Input) > 65536 || !check() {
		return "", ErrStaleRevision
	}
	if crop != "" {
		data, err := base64.StdEncoding.Strict().DecodeString(crop)
		if err != nil || len(data) > 1<<20 {
			return "", errors.New("invalid crop")
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil || cfg.Width > 8192 || cfg.Height > 8192 || cfg.Width*cfg.Height > 16<<20 {
			return "", errors.New("invalid crop")
		}
	}
	return b.generate(ctx, "canvas.run.v1", run, revision, model, prompt, crop, check)
}
func (b *Bridge) generate(ctx context.Context, method, run string, revision int64, model ModelConfig, prompt Prompt, crop string, check func() bool) (string, error) {
	b.mu.Lock()
	_, exists := b.checks[run]
	if exists || len(b.checks) >= 4 {
		b.mu.Unlock()
		return "", errors.New("personal agent is busy")
	}
	b.checks[run] = runAuthority{revision: revision, check: check}
	b.mu.Unlock()
	defer func() { b.mu.Lock(); delete(b.checks, run); b.mu.Unlock() }()
	ref := b.reference(run, revision)
	ref.Image = crop
	ref.Model, ref.Prompt = &model, &prompt
	var text string
	err := b.call(ctx, method, &ref, &text, nil)
	return text, err
}
