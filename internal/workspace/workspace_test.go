package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

func testWorkspace(t *testing.T) *Service {
	t.Helper()
	db, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "workspace.sqlite"))
	must(t, err)
	t.Cleanup(func() { db.Close() })
	return New(context.Background(), db)
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestMarkdownSearchVersionsAndDelete(t *testing.T) {
	s := testWorkspace(t)
	doc, err := s.SaveDocument(DocumentDraft{Title: "Plans", Markdown: "机器人定位 and roadmap"})
	must(t, err)
	for _, query := range []string{"定位", "机器人", "ROADMAP"} {
		hits, err := s.Search(query)
		must(t, err)
		if len(hits) != 1 || hits[0].Ref.ID != doc.Ref.ID {
			t.Fatalf("%q: %#v", query, hits)
		}
	}
	second, err := s.SaveDocument(DocumentDraft{Ref: doc.Ref, Title: "Plans", Markdown: "第二版"})
	must(t, err)
	_, err = s.SaveDocument(DocumentDraft{Ref: doc.Ref, Title: "Stale"})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("stale write: %v", err)
	}
	history, err := s.DocumentHistory(doc.Ref.ID)
	must(t, err)
	if len(history) != 2 || history[1] != doc {
		t.Fatalf("history: %#v", history)
	}
	must(t, s.DeleteObject(second.Ref))
	must(t, s.RebuildSearch())
	for _, query := range []string{"Plans", "定位", "第二"} {
		hits, err := s.Search(query)
		must(t, err)
		if len(hits) != 0 {
			t.Fatalf("deleted content for %q: %#v", query, hits)
		}
	}
}

func TestOrganizationAsOfBothClocks(t *testing.T) {
	s := testWorkspace(t)
	person, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "Dana"})
	must(t, err)
	boss, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "Lee"})
	must(t, err)
	next, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "New manager"})
	must(t, err)
	project, err := s.SaveEntity(EntityDraft{Kind: "project", Name: "Kit"})
	must(t, err)
	e, err := s.SaveExchange(ExchangeDraft{Title: "Interview", Body: "Lee manages Dana", Participants: []string{person.Ref.ID, boss.Ref.ID}})
	must(t, err)
	from, change := "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"
	draft := ClaimDraft{SubjectID: person.Ref.ID, ObjectID: boss.Ref.ID, Predicate: "reports_to", Layer: "fact", Status: "confirmed", ValidFrom: from, Evidence: []EvidenceAnchor{{Source: e.Ref, Quote: "Lee manages Dana"}}}
	first, err := s.SaveClaim(draft)
	must(t, err)
	hits, err := s.AgentEvidence("Dana")
	must(t, err)
	found := false
	for _, h := range hits.Objects {
		if h.Ref == first.Ref {
			found = true
		}
	}
	if !found {
		t.Fatal("Agent missed confirmed reporting history")
	}
	collaboration := draft
	collaboration.Predicate, collaboration.ProjectID = "collaborates_with", project.Ref.ID
	collaboration.ValidTo = "2026-04-01T00:00:00Z"
	_, err = s.SaveClaim(collaboration)
	must(t, err)
	draft.ObjectID, draft.ValidFrom, draft.Supersedes, draft.ReplaceMode = next.Ref.ID, change, first.Ref, "transition"
	replacement, err := s.SaveClaim(draft)
	must(t, err)
	for _, test := range []struct{ valid, known, want string }{
		{from, "", boss.Ref.ID}, {change, "", next.Ref.ID}, {change, first.RecordedAt, boss.Ref.ID},
	} {
		list, err := s.ClaimTimeline(ClaimQuery{EntityID: person.Ref.ID, Predicate: "reports_to", ValidAt: test.valid, KnownAt: test.known})
		must(t, err)
		if len(list) != 1 || list[0].ObjectID != test.want {
			t.Fatalf("timeline %+v, replacement %s, got %#v", test, replacement.Ref.ID, list)
		}
	}
	list, err := s.ClaimTimeline(ClaimQuery{EntityID: person.Ref.ID, Predicate: "collaborates_with", ValidAt: change})
	must(t, err)
	if len(list) != 1 || list[0].ObjectID != boss.Ref.ID {
		t.Fatalf("collaboration changed: %#v", list)
	}
}

func TestClaimTimelineScheduledSuccessor(t *testing.T) {
	today := time.Now().UTC().Truncate(24 * time.Hour)
	from := today.AddDate(0, 0, -30).Format(time.RFC3339)
	scheduled := today.AddDate(0, 0, 30).Format(time.RFC3339)
	rescheduled := today.AddDate(0, 0, 60).Format(time.RFC3339)
	end := today.AddDate(0, 0, 90).Format(time.RFC3339)
	for _, mode := range []string{"correction", "transition"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			entity := func(kind, name string) Entity {
				t.Helper()
				e, err := s.SaveEntity(EntityDraft{Kind: kind, Name: name})
				must(t, err)
				return e
			}
			person := entity("person", "Dana")
			colleague := entity("person", "Lee")
			project := entity("project", "Kit")
			record, err := s.SaveDocument(DocumentDraft{Title: "Plan", Markdown: "Dana and Lee collaborate on Kit."})
			must(t, err)
			draft := ClaimDraft{
				SubjectID: person.Ref.ID, ObjectID: colleague.Ref.ID, ProjectID: project.Ref.ID,
				Predicate: "collaborates_with", Layer: "observation", Status: "confirmed",
				ValidFrom: from, ValidTo: end, Evidence: []EvidenceAnchor{{Source: record.Ref, Quote: record.Markdown}},
			}
			original, err := s.SaveClaim(draft)
			must(t, err)
			draft.ValidFrom, draft.Supersedes, draft.ReplaceMode = scheduled, original.Ref, "transition"
			successor, err := s.SaveClaim(draft)
			must(t, err)

			timeline := func(knownAt string, includeHistory bool) []Claim {
				t.Helper()
				claims, err := s.ClaimTimeline(ClaimQuery{
					EntityID: person.Ref.ID, Predicate: draft.Predicate, KnownAt: knownAt, IncludeHistory: includeHistory,
				})
				must(t, err)
				return claims
			}
			checkChangedAt := func(c Claim, want string) {
				t.Helper()
				raw, err := json.Marshal(c)
				must(t, err)
				var data struct {
					ChangedAt *string `json:"changedAt"`
				}
				must(t, json.Unmarshal(raw, &data))
				if data.ChangedAt == nil {
					if want != "" {
						t.Fatalf("claim %s omitted changedAt, want %s", c.Ref.ID, want)
					}
				} else if want == "" || *data.ChangedAt != want {
					t.Fatalf("claim %s changedAt = %q, want %q (omitted if empty)", c.Ref.ID, *data.ChangedAt, want)
				}
			}

			active := timeline("", false)
			if len(active) != 1 || active[0].Ref.ID != original.Ref.ID || active[0].Status != "confirmed" ||
				active[0].Ref.Revision != original.Ref.Revision+1 || active[0].ValidTo != successor.ValidFrom {
				t.Fatalf("current relation after scheduling = %#v", active)
			}
			checkChangedAt(active[0], successor.RecordedAt)
			atChange := timeline(successor.RecordedAt, false)
			if !reflect.DeepEqual(atChange, active) {
				t.Fatalf("change was not visible at its recording time: %#v", atChange)
			}
			before := timeline(original.RecordedAt, true)
			if len(before) != 1 || before[0].Ref.ID != original.Ref.ID || before[0].ValidTo != original.ValidTo {
				t.Fatalf("history known before scheduling = %#v", before)
			}
			checkChangedAt(before[0], "")

			history := timeline("", true)
			if len(history) != 2 || history[0].Ref != successor.Ref || history[0].Supersedes.ID != original.Ref.ID {
				t.Fatalf("scheduled successor missing from history: %#v", history)
			}
			checkChangedAt(history[0], "")
			draft.Supersedes, draft.ReplaceMode = active[0].Ref, mode
			if mode == "transition" {
				draft.ValidFrom = rescheduled
			}
			if _, err := s.SaveClaim(draft); !errors.Is(err, ErrConflict) {
				t.Fatalf("replacing predecessor using its latest revision = %v, want ErrConflict", err)
			}
			draft.Supersedes = history[0].Ref
			head, err := s.SaveClaim(draft)
			must(t, err)
			if head.Supersedes != successor.Ref || head.ValidTo != successor.ValidTo {
				t.Fatalf("new head = %#v", head)
			}

			updated := timeline("", true)
			if len(updated) != 3 {
				t.Fatalf("expected original plus both successors, got %#v", updated)
			}
			for _, c := range updated {
				switch c.Ref.ID {
				case original.Ref.ID:
					if !reflect.DeepEqual(c, active[0]) {
						t.Fatalf("editing the head changed the original predecessor: %#v", c)
					}
				case successor.Ref.ID:
					checkChangedAt(c, head.RecordedAt)
					if mode == "correction" && c.Status != "superseded" {
						t.Fatalf("corrected successor status = %q", c.Status)
					}
					if mode == "transition" && (c.Status != "confirmed" || c.ValidTo != head.ValidFrom) {
						t.Fatalf("transition did not close the successor at the new boundary: %#v", c)
					}
				case head.Ref.ID:
					checkChangedAt(c, "")
				default:
					t.Fatalf("unexpected claim in history: %#v", c)
				}
			}
		})
	}
}

func TestEntityMergeAliasesAndStableLinks(t *testing.T) {
	s := testWorkspace(t)
	person, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "小李", Aliases: []Alias{{Text: "Lee Old Alias"}}})
	must(t, err)
	duplicate, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "李明"})
	must(t, err)
	sameName, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "李明"})
	must(t, err)
	if sameName.Ref.ID == duplicate.Ref.ID {
		t.Fatal("same names merged automatically")
	}
	doc, err := s.ImportMarkdown(MarkdownFile{Filename: "minutes.md", Markdown: "# 交流\r\n"})
	must(t, err)
	if _, err = s.LinkObjects(LinkDraft{Source: doc.Ref, Target: person.Ref, Role: "mentions"}); err != nil {
		t.Fatal(err)
	}
	renamed, err := s.SaveEntity(EntityDraft{Ref: person.Ref, Kind: "person", Name: "李同学"})
	must(t, err)
	for _, query := range []string{"Lee Old", "小李"} {
		hits, err := s.Search(query)
		must(t, err)
		if len(hits) != 1 || hits[0].Ref != renamed.Ref {
			t.Fatalf("alias %q: %#v", query, hits)
		}
	}
	_, err = s.LinkObjects(LinkDraft{Source: doc.Ref, Target: person.Ref, Role: "mentions"})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("stale link: %v", err)
	}
	_, err = s.LinkObjects(LinkDraft{Source: doc.Ref, Target: Ref{Kind: "entity", ID: "missing", Revision: 1}, Role: "mentions"})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("dangling link: %v", err)
	}
	merged, err := s.MergeEntities(renamed.Ref, duplicate.Ref)
	must(t, err)
	resolved, err := s.ResolveEntity(person.Ref.ID)
	must(t, err)
	if resolved.Ref != merged.Ref {
		t.Fatalf("redirect: %#v", resolved)
	}
	if _, err = s.MergeEntities(merged.Ref, Ref{Kind: "entity", ID: renamed.Ref.ID, Revision: renamed.Ref.Revision + 1}); err == nil {
		t.Fatal("reverse merge would create cycle")
	}
	links, err := s.ListLinks("entity", merged.Ref.ID)
	must(t, err)
	if len(links) != 1 || links[0].Target.ID != person.Ref.ID {
		t.Fatalf("stable links: %#v", links)
	}
	hits, err := s.Search("Lee Old")
	must(t, err)
	if len(hits) != 1 || hits[0].Ref != resolved.Ref {
		t.Fatalf("alias redirect: %#v", hits)
	}
	file, err := s.ExportMarkdown(doc.Ref.ID, 0)
	must(t, err)
	if file.Filename != "minutes.md" || file.Markdown != doc.Markdown {
		t.Fatalf("export: %#v", file)
	}
}

func TestEntityMergeReportingPeriods(t *testing.T) {
	const (
		jan = "2026-01-01T00:00:00Z"
		feb = "2026-02-01T00:00:00Z"
		mar = "2026-03-01T00:00:00Z"
	)
	for _, tc := range []struct {
		name, sourceEnd, targetStart, targetEnd, conflict string
		redirectedSubject, managerIsTarget, transition    bool
	}{
		{name: "overlapping current periods", targetStart: jan, conflict: "overlapping confirmed reporting periods"},
		{name: "overlapping ended periods on a redirected subject", sourceEnd: mar, targetStart: feb, targetEnd: mar,
			redirectedSubject: true, conflict: "overlapping confirmed reporting periods"},
		{name: "self report after redirect", redirectedSubject: true, managerIsTarget: true, conflict: "self-reporting"},
		{name: "one reporting period"},
		{name: "half-open periods share only a boundary", sourceEnd: feb, targetStart: feb},
		{name: "transition closes the original open period", targetStart: mar, transition: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testWorkspace(t)
			person := func(name string) Entity {
				e, err := s.SaveEntity(EntityDraft{Kind: "person", Name: name})
				must(t, err)
				return e
			}
			source, target := person("Duplicate contact"), person("Canonical contact")
			firstManager, secondManager := person("First manager"), person("Second manager")
			record, err := s.SaveDocument(DocumentDraft{Title: "Org", Markdown: "Confirmed reporting lines"})
			must(t, err)
			draft := ClaimDraft{SubjectID: source.Ref.ID, ObjectID: firstManager.Ref.ID, Predicate: "reports_to",
				Status: "confirmed", Layer: "fact", ValidFrom: jan, ValidTo: tc.sourceEnd,
				Evidence: []EvidenceAnchor{{Source: record.Ref, Quote: record.Markdown}}}
			if tc.redirectedSubject {
				draft.SubjectID = person("Former contact").Ref.ID
			}
			if tc.managerIsTarget {
				draft.ObjectID = target.Ref.ID
			}
			first, err := s.SaveClaim(draft)
			must(t, err)
			if tc.redirectedSubject {
				source, err = s.MergeEntities(Ref{Kind: "entity", ID: draft.SubjectID, Revision: 1}, source.Ref)
				must(t, err)
			}
			if tc.transition {
				draft.ValidFrom, draft.ValidTo, draft.Supersedes, draft.ReplaceMode = feb, mar, first.Ref, "transition"
				_, err := s.SaveClaim(draft)
				must(t, err)
			}
			var second Claim
			if tc.targetStart != "" {
				draft.SubjectID, draft.ObjectID = target.Ref.ID, secondManager.Ref.ID
				draft.ValidFrom, draft.ValidTo, draft.Supersedes, draft.ReplaceMode = tc.targetStart, tc.targetEnd, Ref{}, ""
				second, err = s.SaveClaim(draft)
				must(t, err)
			}
			history := func(id string) []Claim {
				claims, err := s.ClaimTimeline(ClaimQuery{EntityID: id, Predicate: "reports_to", IncludeHistory: true})
				must(t, err)
				return claims
			}
			beforeSource, beforeTarget := history(source.Ref.ID), history(target.Ref.ID)

			merged, err := s.MergeEntities(source.Ref, target.Ref)
			if tc.conflict != "" {
				if err == nil || !strings.Contains(err.Error(), tc.conflict) {
					t.Fatalf("merge error = %v, want %q", err, tc.conflict)
				}
				for _, entity := range []Entity{source, target} {
					resolved, err := s.ResolveEntity(entity.Ref.ID)
					must(t, err)
					if !reflect.DeepEqual(resolved, entity) {
						t.Fatalf("rejected merge changed entity or aliases: got %#v, want %#v", resolved, entity)
					}
				}
				if !reflect.DeepEqual(history(source.Ref.ID), beforeSource) || !reflect.DeepEqual(history(target.Ref.ID), beforeTarget) {
					t.Fatal("rejected merge changed reporting history")
				}
				return
			}
			must(t, err)
			resolved, err := s.ResolveEntity(source.Ref.ID)
			must(t, err)
			if merged.Ref.ID != target.Ref.ID || resolved.Ref != merged.Ref {
				t.Fatalf("source reference did not resolve to target: got %#v, want %#v", resolved.Ref, merged.Ref)
			}
			for _, check := range []struct {
				at   string
				want Ref
			}{{jan, first.Ref}, {tc.targetStart, second.Ref}} {
				if check.at == "" {
					continue
				}
				claims, err := s.ClaimTimeline(ClaimQuery{EntityID: merged.Ref.ID, Predicate: "reports_to", ValidAt: check.at})
				must(t, err)
				if len(claims) != 1 || claims[0].Ref.ID != check.want.ID || claims[0].SubjectID != merged.Ref.ID {
					t.Fatalf("merged timeline at %s: got %#v, want only claim %s", check.at, claims, check.want.ID)
				}
			}
			if got, want := len(history(merged.Ref.ID)), len(beforeSource)+len(beforeTarget); got != want {
				t.Fatalf("merged history has %d claims, want %d", got, want)
			}
		})
	}
}

func TestInvalidatingInferencePreservesObservation(t *testing.T) {
	s := testWorkspace(t)
	person, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "A"})
	must(t, err)
	entity, err := s.SaveEntity(EntityDraft{Kind: "topic", Name: "B"})
	must(t, err)
	doc, err := s.SaveDocument(DocumentDraft{Title: "Notes", Markdown: "A discussed B."})
	must(t, err)
	base := ClaimDraft{SubjectID: person.Ref.ID, ObjectID: entity.Ref.ID, Predicate: "knows_about", Layer: "observation", Status: "confirmed",
		Evidence: []EvidenceAnchor{{Source: doc.Ref, Quote: "A discussed B."}}}
	observation, err := s.SaveClaim(base)
	must(t, err)
	base.Layer = "inference"
	guess, err := s.SaveClaim(base)
	must(t, err)
	base.Status, base.Supersedes, base.ReplaceMode = "rejected", guess.Ref, "correction"
	_, err = s.SaveClaim(base)
	must(t, err)
	after, err := s.ClaimTimeline(ClaimQuery{EntityID: person.Ref.ID, IncludeHistory: true})
	must(t, err)
	if len(after) != 3 || after[1].Ref.ID != guess.Ref.ID || after[1].Status != "superseded" ||
		after[2].Ref.ID != observation.Ref.ID || after[2].Status != "confirmed" {
		t.Fatalf("after: %#v", after)
	}
	before, err := s.ClaimTimeline(ClaimQuery{EntityID: person.Ref.ID, IncludeHistory: true, KnownAt: guess.RecordedAt})
	must(t, err)
	if len(before) != 2 || before[0].Status != "confirmed" || before[0].Layer != "inference" {
		t.Fatalf("known beforehand: %#v", before)
	}
	anchor, err := s.GetEvidence(observation.EvidenceRefs[0].ID)
	must(t, err)
	if anchor.Quote != "A discussed B." {
		t.Fatalf("anchor: %#v", anchor)
	}
	must(t, s.DeleteObject(doc.Ref))
	_, err = s.GetEvidence(observation.EvidenceRefs[0].ID)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted evidence leaked: %v", err)
	}
}

func TestCommitmentDirectionsExcludeTentativeFromOverdue(t *testing.T) {
	s := testWorkspace(t)
	me, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "Me"})
	must(t, err)
	peer, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "Peer"})
	must(t, err)
	out, err := s.SaveCommitment(CommitmentDraft{PromisorID: me.Ref.ID, PromiseeID: peer.Ref.ID, Body: "Ship agreed", Status: "agreed", DueAt: "2026-10-01T00:00:00Z"})
	must(t, err)
	in, err := s.SaveCommitment(CommitmentDraft{PromisorID: peer.Ref.ID, PromiseeID: me.Ref.ID, Body: "Maybe send data", Status: "tentative", DueAt: "2026-10-01T00:00:00Z"})
	must(t, err)
	for _, tc := range []struct {
		query CommitmentQuery
		want  []Ref
	}{
		{CommitmentQuery{PersonID: me.Ref.ID, Direction: "outgoing"}, []Ref{out.Ref}},
		{CommitmentQuery{PersonID: me.Ref.ID, Direction: "incoming"}, []Ref{in.Ref}},
		{CommitmentQuery{PersonID: me.Ref.ID, OverdueAt: "2026-11-01T00:00:00Z"}, []Ref{out.Ref}},
	} {
		results, err := s.ListCommitments(tc.query)
		must(t, err)
		if len(results) != 1 || results[0].Ref != tc.want[0] {
			t.Fatalf("%#v: %#v", tc.query, results)
		}
	}
	doc, err := s.SaveDocument(DocumentDraft{Title: "Work item", Markdown: "Work completed."})
	must(t, err)
	_, err = s.LinkObjects(LinkDraft{Source: out.Ref, Target: doc.Ref, Role: "related"})
	must(t, err)
	_, err = s.SaveDocument(DocumentDraft{Ref: doc.Ref, Title: doc.Title, Markdown: "Work independently marked done."})
	must(t, err)
	got, err := s.GetCommitment(out.Ref.ID)
	must(t, err)
	if got.Status != "agreed" || got.Ref != out.Ref {
		t.Fatalf("linked edit altered commitment: %#v", got)
	}
	got.Status = "fulfilled"
	if _, err = s.SaveCommitment(got.CommitmentDraft); err == nil {
		t.Fatal("fulfilled commitment without completion evidence")
	}
}

func TestChinesePairRefresh(t *testing.T) {
	s := testWorkspace(t)
	d, err := s.SaveDocument(DocumentDraft{Title: "员工入职", Markdown: "延期风险"})
	must(t, err)
	check := func(q string, want int) {
		t.Helper()
		var n int
		must(t, s.db.QueryRow("SELECT count(*) FROM business_pair WHERE business_pair MATCH ?", q).Scan(&n))
		hits, err := s.Search(q)
		must(t, err)
		if n != want || len(hits) != want {
			t.Fatal(q, n, hits)
		}
	}
	check("入职", 1)
	check("风险", 1)
	check("职延", 0)
	d.Markdown = "新内容"
	_, err = s.SaveDocument(d.DocumentDraft)
	must(t, err)
	check("风险", 0)
	must(t, s.RebuildSearch())
	check("入职", 1)
	check("风险", 0)
}
