package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestAgentRealSidecarProposalLoop(t *testing.T) {
	s := testWorkspace(t)
	alice, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "Alice"})
	must(t, err)
	bo, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "博文"})
	must(t, err)
	source, err := s.SaveExchange(ExchangeDraft{Title: "Planning", Body: "Alice will send the 机器人 guide.", Participants: []string{alice.Ref.ID, bo.Ref.ID}})
	must(t, err)

	_, err = s.SaveEntity(EntityDraft{Kind: "person", Name: "Unrelated private roster entry"})
	must(t, err)
	related, err := s.SaveDocument(DocumentDraft{Title: "Relevant notes", Markdown: "Meeting acceptance criteria"})
	must(t, err)
	_, err = s.LinkObjects(LinkDraft{Source: bo.Ref, Target: related.Ref, Role: "related"})
	must(t, err)

	const key = "sample-private-test-key"
	var redirected atomic.Bool
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Store(true)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(redirectTarget.Close)
	fixture, err := json.Marshal(modelResult{Commitments: []modelCommitment{
		{PromisorID: alice.Ref.ID, PromiseeID: bo.Ref.ID, Body: "Send guide", Status: "agreed", Quote: source.Body},
		{PromisorID: bo.Ref.ID, PromiseeID: alice.Ref.ID, Body: "Might send notes", Status: "tentative", Quote: source.Body},
	}})
	must(t, err)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect/chat/completions" {
			http.Redirect(w, r, redirectTarget.URL, http.StatusTemporaryRedirect)
			return
		}
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer "+key || r.Method != "POST" {
			http.Error(w, "must not relay provider payload "+key, http.StatusUnauthorized)
			return
		}
		var req struct {
			Model    string
			Stream   bool
			Messages []struct{ Content string }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.Model != "fixture" || !req.Stream {
			http.Error(w, "unexpected request contract", http.StatusBadRequest)
			return
		}
		var text string
		for _, message := range req.Messages {
			text += message.Content
		}
		if strings.Contains(text, "Unrelated private roster entry") {
			t.Error("unrelated entity was transmitted")
		}
		reply := "OK"
		switch {
		case strings.Contains(text, "meeting_brief"):
			for _, fragment := range []string{"Send guide", "Planning", "博文", "Meeting acceptance criteria"} {
				if !strings.Contains(text, fragment) {
					t.Errorf("brief request missed %q", fragment)
				}
			}
			reply = `{"title":"Meeting prep","markdown":"## Open work\n- Send guide"}`
		case strings.Contains(text, "extract"):
			if !strings.Contains(text, "Alice will send the 机器人 guide.") {
				t.Error("exchange body missing")
			}
			reply = string(fixture)
		}
		chunk, _ := json.Marshal(map[string]any{"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture", "choices": []any{
			map[string]any{"index": 0, "delta": map[string]string{"role": "assistant", "content": reply}, "finish_reason": "stop"},
		}})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", chunk)
	}))
	t.Cleanup(api.Close)

	node, err := exec.LookPath("node")
	must(t, err)
	script, err := filepath.Abs("../../sidecar/host.mjs")
	must(t, err)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	root := t.TempDir()
	bridge, err := pi.Start(ctx, node, script, filepath.Join(root, "pi"))
	must(t, err)
	t.Cleanup(bridge.Close)
	agent, err := NewAgent(s, root, func() *pi.Bridge { return bridge })
	must(t, err)
	_, err = agent.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "fixture", APIKey: key})
	must(t, err)
	must(t, agent.TestModelConfig(ModelSettings{}))
	err = agent.TestModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "fixture", APIKey: "wrong-key"})
	if err == nil || strings.Contains(err.Error(), key) {
		t.Fatalf("provider error = %v", err)
	}
	err = agent.TestModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/redirect", Model: "fixture", APIKey: key})
	if err == nil || redirected.Load() {
		t.Fatal("redirected request escaped configured endpoint")
	}
	stored, err := os.ReadFile(workspacePath(t, s))
	must(t, err)
	if strings.Contains(string(stored), key) {
		t.Fatal("credential appeared in SQLite")
	}

	snap, err := agent.SyncContext(PageContext{SchemaVersion: 1, Ref: source.Ref})
	must(t, err)
	run, err := agent.legacyGenerate(snap.Generation, "extract")
	must(t, err)
	if len(run.Proposals) != 2 {
		t.Fatalf("proposals = %#v", run.Proposals)
	}
	before, err := s.ListCommitments(CommitmentQuery{})
	must(t, err)
	if len(before) != 0 {
		t.Fatal("model wrote directly")
	}
	_, err = agent.Decide(ProposalDecision{ID: run.Proposals[1].ID, Revision: 1, Decision: "reject", OperationID: "reject-one"})
	must(t, err)
	decision := ProposalDecision{ID: run.Proposals[0].ID, Revision: 1, Decision: "accept", OperationID: "accept-one"}
	wrongRevision := decision
	wrongRevision.Revision++
	if _, err = agent.Decide(wrongRevision); !errors.Is(err, ErrConflict) {
		t.Fatalf("invalid proposal revision: %v", err)
	}
	// A refused edit must leave both the proposal and the operation reusable.
	assertPending := func(p Proposal, want int) {
		t.Helper()
		var state string
		var revision int64
		var receipts int
		must(t, s.db.QueryRow("SELECT state,revision,(SELECT count(*) FROM agent_audit WHERE proposal_id=?) FROM agent_proposal WHERE id=?", p.ID, p.ID).Scan(&state, &revision, &receipts))
		rows, err := s.ListCommitments(CommitmentQuery{})
		must(t, err)
		if state != "pending" || revision != p.Revision || receipts != 0 || len(rows) != want {
			t.Fatalf("refused decision: state=%s revision=%d receipts=%d commitments=%d", state, revision, receipts, len(rows))
		}
	}
	missing := *run.Proposals[0].Commitment
	missing.Evidence = nil
	decision.Edit = &ProposalContent{Commitment: &missing}
	if _, err = agent.Decide(decision); err == nil || !strings.Contains(err.Error(), "evidence-backed commitment") {
		t.Fatalf("missing proposal evidence: %v", err)
	}
	assertPending(run.Proposals[0], 0)
	edited := *run.Proposals[0].Commitment
	edited.Body = "Send guide by Friday"
	decision.Edit = &ProposalContent{Commitment: &edited}
	accepted, err := agent.Decide(decision)
	must(t, err)
	replayed, err := agent.Decide(decision)
	must(t, err)
	if accepted.Result.ID == "" || replayed.Result != accepted.Result {
		t.Fatalf("operation not idempotent: %#v %#v", accepted, replayed)
	}
	outgoing, err := s.ListCommitments(CommitmentQuery{PersonID: alice.Ref.ID, Direction: "outgoing"})
	must(t, err)
	if len(outgoing) != 1 || outgoing[0].EvidenceID == "" || outgoing[0].Body != edited.Body {
		t.Fatalf("committed = %#v", outgoing)
	}
	ev, err := s.GetEvidence(outgoing[0].EvidenceID)
	must(t, err)
	if ev.Quote != source.Body {
		t.Fatal("evidence changed")
	}

	staleRun, err := agent.legacyGenerate(snap.Generation, "extract")
	must(t, err)
	stale, err := agent.legacyGenerate(snap.Generation, "extract")
	must(t, err)
	staleRunDecision := ProposalDecision{ID: staleRun.Proposals[0].ID, Revision: 1, Decision: "accept", OperationID: "older-run"}
	if _, err = agent.Decide(staleRunDecision); !errors.Is(err, ErrConflict) {
		t.Fatalf("superseded run accepted: %v", err)
	}
	source.Body += " Changed."
	_, err = s.SaveExchange(source)
	must(t, err)
	_, err = agent.Decide(ProposalDecision{ID: stale.Proposals[0].ID, Revision: 1, Decision: "accept", OperationID: "stale"})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("stale source accepted: %v", err)
	}

	assertPending(stale.Proposals[0], 1)
	replayed, err = agent.Decide(decision)
	must(t, err)
	if replayed.Result != accepted.Result {
		t.Fatal("source edit invalidated committed receipt")
	}

	snap, err = agent.SyncContext(PageContext{SchemaVersion: 1, Ref: bo.Ref})
	must(t, err)
	brief, err := agent.legacyGenerate(snap.Generation, "meeting_brief")
	must(t, err)
	if len(brief.Proposals) != 1 {
		t.Fatalf("brief proposals: %#v", brief.Proposals)
	}
	beforeDocs, err := s.ListDocuments()
	must(t, err)
	type outcome struct {
		proposal Proposal
		err      error
	}
	results := make(chan outcome, 2)
	for _, op := range []string{"one", "two"} {
		go func() {
			proposal, err := agent.Decide(ProposalDecision{ID: brief.Proposals[0].ID, Revision: 1, Decision: "accept", OperationID: op})
			results <- outcome{proposal, err}
		}()
	}
	winner, loser := <-results, <-results
	if winner.err != nil {
		winner, loser = loser, winner
	}
	must(t, winner.err)
	if !errors.Is(loser.err, ErrConflict) {
		t.Fatalf("concurrent decision: %v", loser.err)
	}
	afterDocs, err := s.ListDocuments()
	must(t, err)
	if len(afterDocs) != len(beforeDocs)+1 {
		t.Fatalf("concurrent decisions added %d documents", len(afterDocs)-len(beforeDocs))
	}
	saved := winner.proposal
	doc, err := s.GetDocument(saved.Result.ID, 0)
	must(t, err)
	if !strings.Contains(doc.Markdown, "Send guide") {
		t.Fatalf("brief: %#v", doc)
	}
	pending, err := agent.legacyGenerate(snap.Generation, "meeting_brief")
	must(t, err)
	path := workspacePath(t, s)
	must(t, s.db.Close())
	reopened, err := store.Open(context.Background(), path)
	must(t, err)
	t.Cleanup(func() { reopened.Close() })
	restarted, err := NewAgent(New(context.Background(), reopened), root, func() *pi.Bridge { return bridge })
	must(t, err)
	status, err := restarted.GetModelConfig()
	must(t, err)
	if !status.HasKey || status.BaseURL != api.URL+"/v1" {
		t.Fatalf("config after restart: %#v", status)
	}
	if _, err = restarted.Decide(ProposalDecision{ID: pending.Proposals[0].ID, Revision: 1, Decision: "accept", OperationID: "after-restart"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("pending proposal survived restart authority: %v", err)
	}
	result, err := restarted.Decide(decision)
	must(t, err)
	if result.Result != accepted.Result {
		t.Fatal("commit receipt unavailable after restart")
	}
}

func TestOfflinePageContextAndWorkspace(t *testing.T) {
	s := testWorkspace(t)
	agent, err := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, err)
	doc, err := s.ImportMarkdown(MarkdownFile{Filename: "offline.md", Markdown: "离线工作"})
	must(t, err)
	page, err := agent.SyncContext(PageContext{SchemaVersion: 1, Ref: doc.Ref})
	must(t, err)
	config, err := agent.GetModelConfig()
	must(t, err)
	if page.Label != "offline" || config.State != "needs_model" {
		t.Fatalf("offline context: %#v, %#v", page, config)
	}
	hits, err := s.Search("离线")
	must(t, err)
	if len(hits) != 1 || hits[0].Ref != doc.Ref {
		t.Fatalf("offline search: %#v", hits)
	}
}

func workspacePath(t *testing.T, s *Service) string {
	t.Helper()
	var sequence int
	var label, path string
	must(t, s.db.QueryRow("PRAGMA database_list").Scan(&sequence, &label, &path))
	return path
}

func TestVisionToggleKeepsLegacyCredential(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, err)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "https://example.invalid", Model: "deepseek-flash", APIKey: "legacy-secret"}
	_, err = a.SetModelConfig(cfg)
	must(t, err)
	raw, err := s.db.Get(t.Context(), "m1.model")
	must(t, err)
	if strings.Contains(raw, "supportsVision") {
		t.Fatal("legacy AAD changed")
	}
	cfg.APIKey = ""
	for _, flag := range []string{"true", "false", "null"} {
		must(t, json.Unmarshal([]byte(`{"supportsVision":`+flag+"}"), &cfg))
		_, err = a.SetModelConfig(cfg)
		must(t, err)
		status, err := a.GetModelConfig()
		must(t, err)
		model, err := a.config.Resolve(t.Context(), cfg.options(), "")
		must(t, err)
		if model.APIKey != "legacy-secret" || !status.HasKey {
			t.Fatal("key lost")
		}
		for _, value := range []any{status, model} {
			b, err := json.Marshal(value)
			must(t, err)
			if strings.Contains(string(b), `"supportsVision":`+flag) != (flag != "null") {
				t.Fatal("vision override not preserved", flag)
			}
		}
	}
}
