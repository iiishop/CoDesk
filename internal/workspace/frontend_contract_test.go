package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"strconv"
	"strings"
	"testing"
)

// Read the actual write validators, including all case groups. Fail closed
// when a validator is moved or stops using literal cases.
func enumCases(t *testing.T, file, field string) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), file+".go", nil, 0)
	must(t, err)
	var values []string
	ast.Inspect(f, func(n ast.Node) bool {
		sw, ok := n.(*ast.SwitchStmt)
		if !ok || sw.Tag == nil || types.ExprString(sw.Tag) != field {
			return true
		}
		if values != nil {
			t.Fatalf("ambiguous %s in %s", field, file)
		}
		for _, branch := range sw.Body.List {
			for _, expr := range branch.(*ast.CaseClause).List {
				value, err := strconv.Unquote(types.ExprString(expr))
				must(t, err)
				values = append(values, value)
			}
		}
		return false
	})
	if len(values) == 0 {
		t.Fatalf("missing %s switch in %s", field, file)
	}
	return values
}

var updateContract = flag.Bool("update-contract", false, "regenerate the frontend workspace fixture")

func TestFrontendContract(t *testing.T) {
	enums := map[string][]string{
		"chatReference": enumCases(t, "chat", "ref.Kind"),
		"contact":       enumCases(t, "profiles", "c.Kind"),
		"entity":        enumCases(t, "entities", "draft.Kind"),
		"predicate":     enumCases(t, "claims", "draft.Predicate"),
		"layer":         enumCases(t, "claims", "draft.Layer"),
		"status":        enumCases(t, "claims", "draft.Status"),
		"mode":          enumCases(t, "claims", "draft.ReplaceMode"),
		"stance":        enumCases(t, "claims", "stance"),
		"source":        enumCases(t, "exchanges", "ref.Kind"),
		"commitment":    enumCases(t, "commitments", "draft.Status"),
		"direction":     enumCases(t, "commitments", "q.Direction"),
		"role":          enumCases(t, "links", "link.Role"),
		"object":        enumCases(t, "service", "kind"),
	}
	s := testWorkspace(t)
	person, err := s.SaveEntity(EntityDraft{Name: "Ada", Kind: "person"})
	must(t, err)
	doc, err := s.SaveDocument(DocumentDraft{Title: "Food", Markdown: "tea"})
	must(t, err)
	anchor := EvidenceAnchor{Source: doc.Ref, Quote: "tea", Stance: "support"}
	draft := ClaimDraft{SubjectID: person.Ref.ID, Value: "tea", Layer: "fact", Predicate: "preference", Status: "confirmed", ValidFrom: "2025-01-01T00:00:00Z", Evidence: []EvidenceAnchor{anchor}}
	first, err := s.SaveClaim(draft)
	must(t, err)
	draft.Supersedes = first.Ref
	draft.ReplaceMode = "transition"
	draft.ValidFrom = "2090-01-01T00:00:00Z"
	// Replay these requests in order. Only the valid transition may mutate the predecessor.
	type step struct {
		Edit  *DocumentDraft `json:"edit,omitempty"`
		Draft ClaimDraft     `json:"draft"`
		Error string         `json:"error"`
	}
	var steps []step
	check := func(d ClaimDraft, want string) {
		t.Helper()
		_, err := s.SaveClaim(d)
		if want == "" {
			must(t, err)
		} else if err == nil || !strings.HasPrefix(err.Error(), want) || (want == "revision_conflict" && !errors.Is(err, ErrConflict)) {
			t.Fatalf("%+v: expected %q, got %v", d, want, err)
		}
		steps = append(steps, step{Draft: d, Error: want})
	}
	bad := draft
	bad.Supersedes.Revision++
	check(bad, "revision_conflict")
	bad = draft
	bad.Evidence = nil
	check(bad, "claim requires")
	bad = draft
	missing := anchor
	missing.Source.Revision++
	bad.Evidence = []EvidenceAnchor{missing}
	check(bad, "object_not_found")
	bad = draft
	anchor.Stance = "supports"
	bad.Evidence = []EvidenceAnchor{anchor}
	check(bad, "invalid evidence stance")
	// A real edit must not invalidate the original evidence revision.
	edit := DocumentDraft{Ref: doc.Ref, Title: "Food", Markdown: "coffee"}
	_, err = s.SaveDocument(edit)
	must(t, err)
	check(draft, "")
	steps[len(steps)-1].Edit = &edit
	check(draft, "revision_conflict")
	draft.Supersedes.Revision++
	draft.ValidFrom = "2080-01-01T00:00:00Z"
	check(draft, "revision_conflict") // current revision but changedAt already set
	data, err := json.MarshalIndent(map[string]any{"enums": enums, "first": first.ClaimDraft, "steps": steps}, "", "  ")
	must(t, err)
	// Normalize only opaque IDs. No clocks or random values in the checked-in fixture.
	data = []byte(strings.NewReplacer(person.Ref.ID, "person-1", doc.Ref.ID, "doc-1", first.Ref.ID, "claim-1").Replace(string(data)) + "\n")
	const path = "../../frontend/src/test/workspaceContract.json"
	if *updateContract {
		must(t, os.WriteFile(path, data, 0644))
	}
	got, err := os.ReadFile(path)
	must(t, err)
	if !bytes.Equal(bytes.ReplaceAll(got, []byte("\r\n"), []byte("\n")), data) {
		t.Fatal("Go contract drift: review changes and regenerate with go test ./internal/workspace -run TestFrontendContract -count=1 -update-contract")
	}
}
