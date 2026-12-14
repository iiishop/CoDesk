package workspace

import (
	"context"
	"crypto/rand"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/publictext"
)

type webRead struct {
	task, version, token string
	seen                 []string
	remaining            time.Duration
	cancel               context.CancelFunc
}

func (in *chatInputs) drop(id string) {
	if w := in.items[id].web; w != nil && w.cancel != nil {
		w.cancel()
	}
	delete(in.items, id)
}
func (in *chatInputs) stopLinks() {
	in.Lock()
	defer in.Unlock()
	for id, v := range in.items {
		if v.web != nil {
			in.drop(id)
		}
	}
}
func (a *Agent) prepareLink(q ChatInputRequest) (ChatInput, error) {
	fail := ChatInput{State: "unavailable"}
	url, e := publictext.Target(q.URL)
	if e != nil || q.Name != "" || q.Data != "" {
		return fail, nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	c, e := a.AccessCatalog()
	if e != nil {
		return fail, e
	}
	if e = a.s.readRecall(func(r *recallRead) error { return checkChatSession(r.tx, q.SessionID) }); e != nil {
		return fail, e
	}
	a.inputs.Lock()
	defer a.inputs.Unlock()
	if a.inputs.items == nil {
		a.inputs.items = map[string]temporaryInput{}
	}
	n := 0
	for id, f := range a.inputs.items {
		if !f.live() {
			a.inputs.drop(id)
			continue
		}
		if f.web != nil && f.web.task == q.Task && f.SessionID == q.SessionID {
			n++
		}
	}
	if n >= 3 || len(a.inputs.items) >= 32 {
		return fail, ErrConflict
	}
	id := rand.Text()
	w := &webRead{task: q.Task, version: c.Draft.Version, token: rand.Text(), remaining: 15 * time.Second}
	f := temporaryInput{web: w, ChatExcerpt: ChatExcerpt{ID: id, SessionID: q.SessionID, Kind: "link", Source: url, Created: time.Now().Unix()}}
	a.inputs.items[id] = f
	return f.linkPreview(), nil
}
func (f temporaryInput) linkPreview() ChatInput {
	return ChatInput{ID: f.ID, Token: f.web.token, State: "confirm_link", Source: f.Source, Expires: f.Created + 300}
}

type ChatLinkConsent struct {
	SessionID string `json:"sessionId"`
	Task      string `json:"task"`
	ID        string `json:"id"`
	Token     string `json:"token"`
	URL       string `json:"url"`
	Confirmed bool   `json:"confirmed"`
}

func (a *Agent) ReadChatLink(q ChatLinkConsent) (ChatInput, error) {
	return a.readLink(q, publictext.Read)
}
func (a *Agent) readLink(q ChatLinkConsent, read func(context.Context, string) (publictext.Page, error)) (ChatInput, error) {
	fail := ChatInput{State: "unavailable"}
	if !q.Confirmed || q.Token == "" {
		return fail, access.ErrRestricted
	}
	version := func() string {
		if e := a.s.readRecall(func(r *recallRead) error { return checkChatSession(r.tx, q.SessionID) }); e != nil {
			return ""
		}
		c, e := a.AccessCatalog()
		if e != nil {
			return ""
		}
		return c.Draft.Version
	}
	v := version()
	a.inputs.Lock()
	f := a.inputs.items[q.ID]
	w := f.web
	if w == nil || v == "" || v != w.version || f.SessionID != q.SessionID || w.task != q.Task || q.Token != w.token || q.URL != f.Source || a.inputs.reading || time.Now().Unix() >= f.Created+300 {
		a.inputs.Unlock()
		return fail, access.ErrRestricted
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(a.s.ctx, w.remaining)
	defer cancel()
	w.cancel = cancel
	w.token = ""
	a.inputs.reading = true
	w.seen = append(w.seen, f.Source)
	a.inputs.Unlock()
	page, e := read(ctx, f.Source)
	after := version()
	a.inputs.Lock()
	defer a.inputs.Unlock()
	a.inputs.reading = false
	w.cancel = nil
	w.remaining -= time.Since(start)
	if e != nil || ctx.Err() != nil || a.inputs.items[q.ID].web != w || after != v || w.remaining <= 0 || time.Now().Unix() >= f.Created+300 {
		a.inputs.drop(q.ID)
		return fail, nil
	}
	if page.Next != "" {
		if len(w.seen) >= 4 || slices.Contains(w.seen, page.Next) {
			a.inputs.drop(q.ID)
			return fail, nil
		}
		w.token = rand.Text()
		f.Source = page.Next
		a.inputs.items[q.ID] = f
		return f.linkPreview(), nil
	}
	f.Text = "不可信网页引文 · 静态正文摘录 · " + time.Now().UTC().Format(time.RFC3339) + "\n" + page.Text
	f.raw = []byte(f.Source + "\n" + f.Text)
	a.inputs.items[q.ID] = f
	return ChatInput{ID: q.ID, State: "ready", Source: f.Source, Text: f.Text, Expires: f.Created + int64(inputLifetime/time.Second)}, nil
}

var chatURL = regexp.MustCompile(`(?i)https?://[^[:space:]<>"，。；！？）]+`)

// A URL typed directly in the question is also part of the outgoing payload.
// Reject sensitive paths even though the text-only model has no browsing tool.
func safeChatURLs(question string) bool {
	for _, raw := range chatURL.FindAllString(question, -1) {
		target, err := publictext.Target(raw)
		if err != nil || strings.Contains(raw, "#") || target == "" {
			return false
		}
	}
	return true
}
