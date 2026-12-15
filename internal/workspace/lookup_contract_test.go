package workspace

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/pi"
)

// Capture what the real SDK sends, not just the host's schema inputs.
func TestLookupContractPi(t *testing.T) {
	t.Parallel()
	d := researchFixture(t)
	for _, tc := range []struct {
		name, purpose   string
		history, manual bool
	}{
		{"private", "private", true, false}, {"noHistory", "private", false, false}, {"audience", "selected", true, false}, {"frozen", "", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := ChatRequest{IncludeHistory: tc.history, ManualOnly: tc.manual}
			if tc.purpose == "selected" {
				q.Audience = []string{"recipient"}
			}
			p, _ := withLookupPolicy(pi.Prompt{System: "system", Input: "question"}, modelLookup{}, q, chatPreview{})
			_, err := d.bridge().ChatTools(t.Context(), tc.name, pi.ModelConfig{BaseURL: d.cfg.BaseURL, Model: d.cfg.Model, APIKey: d.cfg.APIKey}, p, func() bool { return true }, nil)
			must(t, err)
			type property struct {
				Enum  []string
				Items struct{ Enum []string }
			}
			type options map[string]property
			type spec struct {
				Properties options
				If         struct {
					Properties map[string]struct{ Const string }
				}
				Then struct{ Properties options }
				Else *spec
			}
			var req struct {
				Tools []struct {
					Function struct {
						Name       string
						Parameters spec
					}
				}
			}
			must(t, json.Unmarshal([]byte(<-d.requests), &req))
			found := false
			for _, tool := range req.Tools {
				if tool.Function.Name != "codesk_lookup" {
					continue
				}
				found = true
				spec := tool.Function.Parameters
				if !slices.Equal(spec.Properties["purpose"].Enum, []string{tc.purpose}) {
					t.Errorf("purpose %v", spec.Properties["purpose"].Enum)
				}
				history := tc.history && tc.purpose == "private"
				if _, ok := spec.Properties["history"]; ok != history || slices.Contains(spec.Properties["scope"].Enum, "lastStatement") != history {
					t.Error("history scope leaked or missing")
				}
				// A shared list of all possible kinds caused the model to send
				// project filters to the workspace. The allowed values depend on scope.
				if len(spec.Properties["kinds"].Items.Enum) > 0 {
					t.Error("cross-scope filter list")
				}
				legal := map[string][]string{}
				for branch := &spec; branch != nil; branch = branch.Else {
					legal[branch.If.Properties["scope"].Const] = branch.Then.Properties["kinds"].Items.Enum
				}
				for _, scope := range []string{"workspace", "project"} {
					for _, kind := range []string{"organization", "affiliation", "paragraph", "people", "documents", "role", "employment", "currentName", "member"} {
						l := modelLookup{Scope: scope, Purpose: tc.purpose, Query: "合成", Kinds: []string{kind}}
						if slices.Contains(legal[scope], kind) != l.valid() {
							t.Errorf("Pi and Go disagree: %s %s", scope, kind)
						}
					}
				}
			}
			if found == tc.manual {
				t.Error("lookup availability", found)
			}
		})
	}
}

func TestLookupContractRejectsInvalidFilters(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	for i, raw := range []string{
		`{"purpose":"private","scope":"workspace","query":"合成","kinds":["organization","role"],"offset":1}`,
		`{"purpose":"private","scope":"workspace","query":"合成","kinds":["employment","currentName"]}`,
		`{"purpose":"selected","scope":"workspace","query":"合成","kinds":["organization","member"],"latest":true}`,
		`{"purpose":"selected","scope":"workspace","query":"合成"}`,
		`{"purpose":"private","scope":"project","query":"合成","kinds":["affiliation"]}`,
	} {
		id := string(rune('a' + i))
		ans := d.model(`{"lookup":`+raw+`}`, d.plan("invalid"+id, "核实档案"))
		if ans.Lookup || ans.Canvas || ans.Batch != nil || ans.Text != invalidLookup || strings.Contains(ans.Text, "来源") {
			t.Error(raw, ans)
		}
	}
}

func TestLookupContractScope(t *testing.T) {
	audience := ChatRequest{Audience: []string{"recipient"}, IncludeHistory: true}
	for _, q := range []ChatRequest{{}, audience, {ManualOnly: true}, {ReviewOf: "previous"}} {
		if strings.Contains(q.turnPolicy(), "lastStatement") {
			t.Fatal("history unavailable")
		}
		opt := q.lookupOptions()
		if opt == nil {
			continue
		}
		l := modelLookup{Purpose: opt.Purpose, Scope: "workspace", Query: "青禾"}
		if !l.allowed(opt, false) {
			t.Fatal("valid lookup rejected")
		}
		l.History = "不可回传"
		if l.allowed(opt, false) {
			t.Fatal("unexpected history term")
		}
		if (modelLookup{Scope: "lastStatement", Purpose: opt.Purpose}).allowed(opt, false) {
			t.Fatal("unexpected quotation")
		}
	}
	used := modelLookup{Scope: "workspace", Query: "青禾", Purpose: "selected", Kinds: []string{"person", "affiliation"}}
	p, _ := withLookupPolicy(pi.Prompt{}, used, audience, chatPreview{page: &lookupPage{}})
	if len(p.AnswerViews) > 0 || p.Lookup == nil || p.Lookup.Purpose != "selected" || p.Lookup.History {
		t.Fatal("filtered empty page did not allow scoped refinement")
	}
	used.Kinds = nil
	p, _ = withLookupPolicy(pi.Prompt{}, used, audience, chatPreview{page: &lookupPage{}})
	if !slices.Equal(p.AnswerViews, []string{"unverified"}) {
		t.Fatal("empty page offered unsupported facts")
	}
}

func TestEmptySubjectPolicy(t *testing.T) {
	for _, tc := range []struct {
		q          ChatRequest
		canResolve bool
	}{
		{ChatRequest{IncludeHistory: true}, true},
		{ChatRequest{}, false},
		{ChatRequest{IncludeHistory: true, Audience: []string{"recipient"}}, false},
		{ChatRequest{IncludeHistory: true, ManualOnly: true}, false},
	} {
		p, _ := withLookupPolicy(pi.Prompt{System: "previous policy"}, modelLookup{Scope: "workspace", Query: "untrusted query"}, tc.q, chatPreview{page: &lookupPage{}})
		if strings.Contains(p.System, "lastStatement") != tc.canResolve || strings.Contains(p.System, "untrusted query") || tc.canResolve && strings.Contains(p.System, "previous policy") {
			t.Errorf("empty page reference resolution: %+v", p)
		}
	}
}
