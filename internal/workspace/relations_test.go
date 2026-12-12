package workspace

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestOrganizationRelationLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), store.Filename)
	open := func() *Service {
		db, err := store.Open(context.Background(), path)
		must(t, err)
		return New(context.Background(), db)
	}
	s := open()
	a, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "同名", Bio: "独立甲"})
	must(t, err)
	b, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "同名", Bio: "独立乙"})
	must(t, err)
	person, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "林", Affiliations: []Affiliation{{OrganizationID: a.Ref.ID, DepartmentName: "研发部"}}})
	must(t, err)
	d := OrganizationRelationDraft{Source: a.Ref, Target: b.Ref, Forward: "母公司", Reverse: "子公司"}
	r, err := s.SaveOrganizationRelation(d)
	must(t, err)
	if r.ID == "" || r.Revision != 1 || r.Action != "created" {
		t.Fatal(r)
	}
	for _, bad := range []OrganizationRelationDraft{
		d, {Source: b.Ref, Target: a.Ref, Forward: "子公司", Reverse: "母公司"},
		{Source: a.Ref, Target: a.Ref, Forward: "甲", Reverse: "乙"},
		{Source: a.Ref, Target: person.Ref, Forward: "甲", Reverse: "乙"},
		{Source: a.Ref, Target: b.Ref, Forward: " ", Reverse: "乙"},
	} {
		if _, err = s.SaveOrganizationRelation(bad); err == nil {
			t.Fatal("accepted", bad)
		}
	}
	partner, err := s.SaveOrganizationRelation(OrganizationRelationDraft{Source: b.Ref, Target: a.Ref, Forward: "合作伙伴", Reverse: "合作伙伴"})
	must(t, err)
	if err = s.DeleteObject(a.Ref); err == nil {
		t.Fatal("deleted linked org")
	}
	b.Name = "新名称"
	b, err = s.SaveEntity(b.EntityDraft)
	must(t, err)
	if _, err = s.SaveOrganizationRelation(r.OrganizationRelationDraft); !errors.Is(err, ErrConflict) {
		t.Fatal("stale target", err)
	}
	for _, id := range []string{a.Ref.ID, b.Ref.ID} {
		list, err := s.ListOrganizationRelations(id)
		must(t, err)
		if len(list) != 2 || list[1].TargetName != b.Name || list[1].Target != b.Ref || list[1].Source != a.Ref || list[1].Forward != "母公司" || list[1].Reverse != "子公司" {
			t.Fatal(list)
		}
	}
	edit := OrganizationRelationDraft{ID: r.ID, Revision: 1, Source: b.Ref, Target: a.Ref, Forward: "渠道方", Reverse: "品牌方"}
	changed, err := s.SaveOrganizationRelation(edit)
	must(t, err)
	if changed.Revision != 2 || changed.Action != "edited" {
		t.Fatal(changed)
	}
	if _, err = s.EndOrganizationRelation(r.ID, 1); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err = s.SaveOrganizationRelation(edit); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	ended, err := s.EndOrganizationRelation(r.ID, 2)
	must(t, err)
	if ended.Action != "ended" || ended.Revision != 3 {
		t.Fatal(ended)
	}
	if _, err = s.EndOrganizationRelation(r.ID, 3); err == nil {
		t.Fatal("ended twice")
	}
	must(t, s.db.Close())
	s = open()
	defer s.db.Close()
	for _, id := range []string{a.Ref.ID, b.Ref.ID} {
		list, err := s.ListOrganizationRelations(id)
		must(t, err)
		if len(list) != 1 || list[0].ID != partner.ID {
			t.Fatal(list)
		}
		h, err := s.OrganizationRelationHistory(id)
		must(t, err)
		if len(h) != 4 || h[0] != ended || h[1] != changed || h[3] != r {
			t.Fatal(h)
		}
	}
	for _, e := range []Entity{a, b, person} {
		got, err := s.ResolveEntity(e.Ref.ID)
		must(t, err)
		if got.Ref != e.Ref || got.Bio != e.Bio {
			t.Fatal(got)
		}
		if e.Kind == "person" && (len(got.Affiliations) != 1 || got.Affiliations[0] != person.Affiliations[0]) {
			t.Fatal(got)
		}
	}
}

func TestOrganizationRelationMerge(t *testing.T) {
	s := testWorkspace(t)
	org := func(name string) Ref {
		e, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: name})
		must(t, err)
		return e.Ref
	}
	a, b, c := org("A"), org("B"), org("C")
	add := func(x, y Ref, f, r string) OrganizationRelation {
		v, err := s.SaveOrganizationRelation(OrganizationRelationDraft{Source: x, Target: y, Forward: f, Reverse: r})
		must(t, err)
		return v
	}
	add(a, b, "总公司", "分公司")
	add(a, c, "控股", "被控股")
	kept := add(c, b, "被控股", "控股")
	moved := add(c, a, "供应商", "客户")
	merged, err := s.MergeEntities(a, b)
	must(t, err)
	for _, id := range []string{a.ID, b.ID, c.ID} {
		list, err := s.ListOrganizationRelations(id)
		must(t, err)
		if len(list) != 2 || list[0].ID != moved.ID || list[0].Revision != 2 || list[1].ID != kept.ID {
			t.Fatal(list)
		}
		for _, v := range list {
			if v.Source != c || v.Target != merged.Ref {
				t.Fatal(v)
			}
		}
	}
	h, err := s.OrganizationRelationHistory(b.ID)
	must(t, err)
	counts := map[string]int{}
	for _, v := range h {
		counts[v.Action]++
	}
	if len(h) != 7 || counts["created"] != 4 || counts["merged_self"] != 1 || counts["merged_duplicate"] != 1 || counts["redirected"] != 1 {
		t.Fatal(h)
	}
}

func TestOrganizationRelationPresetsAndConflict(t *testing.T) {
	s := testWorkspace(t)
	a, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲"})
	must(t, err)
	b, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "乙"})
	must(t, err)
	c, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "丙"})
	must(t, err)
	pairs := [][2]string{{"母公司", "子公司"}, {"总公司", "分公司"}, {"控股", "被控股"}, {"投资", "被投资"}, {"合作伙伴", "合作伙伴"}, {"供应商", "客户"}, {" OEM ", "品牌商"}}
	for _, pair := range pairs {
		d := OrganizationRelationDraft{Source: a.Ref, Target: b.Ref, Forward: pair[0], Reverse: pair[1]}
		r, err := s.SaveOrganizationRelation(d)
		must(t, err)
		d.Source, d.Target, d.Forward, d.Reverse = b.Ref, a.Ref, d.Reverse, d.Forward
		if _, err = s.SaveOrganizationRelation(d); err == nil {
			t.Fatal("opposite duplicate", d)
		}
		if r.Action != "created" {
			t.Fatal(r)
		}
	}
	list, err := s.ListOrganizationRelations(b.Ref.ID)
	must(t, err)
	if len(list) != len(pairs) || list[0].Forward != "OEM" {
		t.Fatal(list)
	}
	bad := list[0].OrganizationRelationDraft
	bad.Target = c.Ref
	if _, err = s.SaveOrganizationRelation(bad); !errors.Is(err, ErrConflict) {
		t.Fatal("changed endpoints", err)
	}
	bad = list[0].OrganizationRelationDraft
	bad.Forward, bad.Reverse = list[1].Forward, list[1].Reverse
	if _, err = s.SaveOrganizationRelation(bad); err == nil {
		t.Fatal("duplicate edit")
	}
	// A failed history append must roll back the entity redirect and all edges.
	_, err = s.db.Exec(`CREATE TRIGGER reject_history BEFORE INSERT ON organization_relation_revision WHEN NEW.forward='投资' BEGIN SELECT RAISE(ABORT,'history fault'); END`)
	must(t, err)
	if _, err = s.MergeEntities(a.Ref, c.Ref); err == nil || !strings.Contains(err.Error(), "history fault") {
		t.Fatal(err)
	}
	h, err := s.OrganizationRelationHistory(a.Ref.ID)
	must(t, err)
	if !slices.Equal(h, list) {
		t.Fatal(h)
	}
	got, err := s.ResolveEntity(a.Ref.ID)
	must(t, err)
	if got.Ref != a.Ref {
		t.Fatal(got)
	}
	_, err = s.db.Exec("DROP TRIGGER reject_history")
	must(t, err)
	dst, err := s.MergeEntities(a.Ref, c.Ref)
	must(t, err)
	list, err = s.ListOrganizationRelations(b.Ref.ID)
	must(t, err)
	if len(list) != len(pairs) {
		t.Fatal(list)
	}
	for _, r := range list {
		if r.Source != dst.Ref || r.Target != b.Ref || r.Action != "redirected" {
			t.Fatal(r)
		}
	}
}
