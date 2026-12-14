package workspace

import (
	"crypto/rand"
	"encoding/base64"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	parser "github.com/iiishop/CoDesk/internal/extract"
)

type ChatInputRequest struct {
	SessionID string `json:"sessionId"`
	Task      string `json:"task"`
	Name      string `json:"name,omitempty"`
	Data      string `json:"data,omitempty"`
	URL       string `json:"url,omitempty"`
}

type ChatInput struct {
	ID      string `json:"id,omitempty"`
	State   string `json:"state"`
	Source  string `json:"label"`
	Text    string `json:"preview,omitempty"`
	Expires int64  `json:"expires,omitempty"`
}

type chatInputs struct {
	sync.Mutex
	items map[string]ChatExcerpt
}

const inputLifetime = 30 * time.Minute

func (a *Agent) storeInput(session, kind, source, text string) (ChatInput, error) {
	var out ChatInput
	err := a.s.readRecall(func(r *recallRead) error {
		if err := checkChatSession(r.tx, session); err != nil {
			return err
		}
		a.inputs.Lock()
		defer a.inputs.Unlock()
		if a.inputs.items == nil {
			a.inputs.items = map[string]ChatExcerpt{}
		}
		now := time.Now()
		for id, v := range a.inputs.items {
			if !now.Before(time.Unix(v.Created, 0).Add(inputLifetime)) {
				delete(a.inputs.items, id)
			}
		}
		if len(a.inputs.items) >= 32 {
			return ErrConflict
		}
		id := rand.Text()
		a.inputs.items[id] = ChatExcerpt{ID: id, Kind: kind, SessionID: session, Created: now.Unix(), Text: text, Source: source}
		out = ChatInput{ID: id, State: "ready", Source: source, Text: text, Expires: now.Add(inputLifetime).Unix()}
		return nil
	})
	return out, err
}

// Only bytes provided by the picker or clipboard. Never resolve a local path.
func (a *Agent) PrepareChatInput(req ChatInputRequest) (ChatInput, error) {
	if !logical(req.Task) || len(req.Task) > 128 {
		return ChatInput{}, ErrConflict
	}
	if req.URL != "" {
		return ChatInput{State: "unavailable"}, nil
	}
	session, name, data := req.SessionID, req.Name, req.Data
	out := ChatInput{Source: name, State: "unsupported"}
	if !required(name, 255) || strings.ContainsAny(name, "/\\:\r\n") {
		return ChatInput{}, ErrConflict
	}
	ext := strings.ToLower(filepath.Ext(name))
	if !slices.Contains([]string{".txt", ".md", ".pdf", ".docx", ".xlsx", ".pptx", ".png", ".jpeg", ".jpg", ".webp"}, ext) {
		return out, nil
	}
	if len(data) > 24<<20 {
		out.State = "too_large"
		return out, nil
	}
	if err := a.s.readRecall(func(r *recallRead) error { return checkChatSession(r.tx, session) }); err != nil {
		return out, err
	}
	b, err := base64.StdEncoding.DecodeString(data)
	out.State = "invalid"
	if err != nil || len(b) == 0 {
		return out, nil
	}
	body, state, err := parser.Run(a.s.ctx, ext, b)
	if err != nil {
		return out, nil
	}
	if state == "pending_vision" || strings.TrimSpace(body) == "" {
		out.State = "pending_vision"
		return out, nil
	}
	if len(body) > 16000 {
		out.State = "too_large"
		return out, nil
	}
	if state != "ready" {
		out.State = state
		out.Text = body
		return out, nil
	}
	return a.storeInput(session, "file", name, body)
}

func (a *Agent) DiscardChatInput(id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.inputs.Lock()
	defer a.inputs.Unlock()
	if _, ok := a.inputs.items[id]; !ok {
		return ErrNotFound
	}
	delete(a.inputs.items, id)
	a.disclosure.chat = chatPreview{}
	return nil
}

func (a *Agent) inputContext(q ChatRequest) ([]ChatExcerpt, error) {
	if len(q.Inputs) == 0 {
		return nil, nil
	}
	a.inputs.Lock()
	defer a.inputs.Unlock()
	var out []ChatExcerpt
	for i, id := range q.Inputs {
		v, ok := a.inputs.items[id]
		if !ok || v.SessionID != q.SessionID || slices.Contains(q.Inputs[:i], id) || excluded(q.Excluded, access.Ref{Kind: "input", ID: id}) || !time.Now().Before(time.Unix(v.Created, 0).Add(inputLifetime)) {
			return nil, access.ErrRestricted
		}
		out = append(out, v)
	}
	return out, nil
}
