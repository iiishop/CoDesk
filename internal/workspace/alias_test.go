package workspace

import (
	"path/filepath"
	"slices"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestMergedAliasCRUD(t *testing.T) {
	s := testWorkspace(t)
	a, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "甲", Aliases: []Alias{{Text: "LinQA", Source: "朋友"}}})
	must(t, err)
	b, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "乙"})
	must(t, err)
	b, err = s.MergeEntities(a.Ref, b.Ref)
	must(t, err)
	t.Log("merged", b.Aliases)
	b.Aliases = []Alias{{Text: "NewQA", Source: "朋友"}}
	b, err = s.SaveEntity(b.EntityDraft)
	must(t, err)
	t.Log("edited", b.Aliases)
	b.Aliases = []Alias{}
	b, err = s.SaveEntity(b.EntityDraft)
	must(t, err)
	b, err = s.ResolveEntity(a.Ref.ID)
	must(t, err)
	t.Log("cleared", b.Aliases)
	if len(b.Aliases) != 1 || b.Aliases[0].Scope != "former_name" {
		t.Errorf("expected only former name after explicit clear, got %+v", b.Aliases)
	}
	hits, err := s.Search("LinQA")
	must(t, err)
	for _, h := range hits {
		if h.Ref.ID == b.Ref.ID {
			t.Error("deleted alias still matches merged entity")
		}
	}
}

// Reopen before the first edit: existing workspaces still have ordinary
// aliases on each original ID, including sources several redirects away.
func TestMergedAliasChainReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), store.Filename)
	open := func() *Service {
		db, err := store.Open(t.Context(), path)
		must(t, err)
		return New(t.Context(), db)
	}
	s := open()
	defer func() { must(t, s.db.Close()) }()
	reopen := func() { must(t, s.db.Close()); s = open() }
	create := func(name string, alias Alias) Entity {
		e, err := s.SaveEntity(EntityDraft{Kind: "person", Name: name, Aliases: []Alias{alias}})
		must(t, err)
		return e
	}
	old := Alias{Text: "OldAlias", Scope: "work", Source: "朋友"}
	keep := Alias{Text: "KeepAlias", Source: "同事"}
	other := Alias{Text: "KeepAlias", Source: "名片"}
	a, b, c := create("甲方", old), create("乙方", keep), create("丙方", other)
	separate := create("旁人", old)
	link, err := s.LinkObjects(LinkDraft{Source: a.Ref, Target: separate.Ref, Role: "related"})
	must(t, err)
	b, err = s.MergeEntities(a.Ref, b.Ref)
	must(t, err)
	c, err = s.MergeEntities(b.Ref, c.Ref)
	must(t, err)
	check := func(want ...Alias) {
		t.Helper()
		for _, id := range []string{a.Ref.ID, b.Ref.ID, c.Ref.ID} {
			got, err := s.ResolveEntity(id)
			must(t, err)
			if got.Ref != c.Ref || len(got.Aliases) != len(want) {
				t.Fatalf("%s resolved to %+v, want %v", id, got, want)
			}
			for _, v := range want {
				if !slices.Contains(got.Aliases, v) {
					t.Fatalf("missing %+v in %+v", v, got.Aliases)
				}
			}
		}
		links, err := s.ListLinks("entity", c.Ref.ID)
		must(t, err)
		if len(links) != 1 || links[0] != link {
			t.Fatal(links)
		}
		assertProfileSearch(t, s, separate.Ref, true, old.Text)
	}
	first := Alias{Text: a.Name, Scope: "former_name", Source: "merge"}
	second := Alias{Text: b.Name, Scope: "former_name", Source: "merge"}
	reopen()
	check(first, second, old, keep, other)
	c.Aliases = nil
	c.Name = "新名称"
	c, err = s.SaveEntity(c.EntityDraft)
	must(t, err)
	renamed := Alias{Text: "丙方", Scope: "former_name", Source: "rename"}
	check(first, second, renamed, old, keep, other)
	bad := c.EntityDraft
	bad.Aliases = []Alias{{Text: "PartialAlias"}, {Text: " "}}
	if _, err = s.SaveEntity(bad); err == nil {
		t.Fatal("invalid alias accepted")
	}
	check(first, second, renamed, old, keep, other)
	assertProfileSearch(t, s, c.Ref, false, "PartialAlias")
	verifyPersistence := func(verify func()) {
		t.Helper()
		verify()
		reopen()
		verify()
		must(t, s.RebuildSearch())
		verify()
	}
	updated := old
	updated.Text = "NewAlias"
	c.Aliases = []Alias{updated, keep, other}
	c, err = s.SaveEntity(c.EntityDraft)
	must(t, err)
	verifyPersistence(func() {
		check(first, second, renamed, updated, keep, other)
		assertProfileSearch(t, s, c.Ref, false, old.Text)
		assertProfileSearch(t, s, c.Ref, true, updated.Text, keep.Text)
	})
	c.Aliases = []Alias{}
	c, err = s.SaveEntity(c.EntityDraft)
	must(t, err)
	verifyPersistence(func() {
		check(first, second, renamed)
		assertProfileSearch(t, s, c.Ref, false, old.Text, updated.Text, keep.Text)
		assertProfileSearch(t, s, c.Ref, true, first.Text, second.Text, renamed.Text)
	})
}
