package pi

import (
	"context"
	"errors"
)

const maxFrame = 256 * 1024

type ModelConfig struct {
	BaseURL string `json:"baseUrl"`
	Model   string `json:"model"`
	APIKey  string `json:"apiKey"`
}

type Prompt struct {
	System string `json:"system"`
	Input  string `json:"input"`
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

func (b *Bridge) Generate(ctx context.Context, run string, revision int64, model ModelConfig, prompt Prompt, check func() bool) (string, error) {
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
	ref.Model, ref.Prompt = &model, &prompt
	var text string
	err := b.call(ctx, "model.run", &ref, &text, nil)
	return text, err
}
