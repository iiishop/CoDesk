package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

func profileDraft(t *testing.T, raw string) EntityDraft {
	t.Helper()
	var d EntityDraft
	must(t, json.Unmarshal([]byte(raw), &d))
	return d
}

const multiProfile = `{"kind":"person","name":"林","bio":"第一行\n第二行","tags":["核心组"," 核心组 ","伙伴"],
"aliases":[{"text":"Lin","source":"朋友"},{"text":"Lynn"}],
"affiliations":[{"organizationName":"迦智","departmentName":"研发部","title":"CTO","isCurrent":true},{"organizationName":"远山","departmentName":"研发部","title":"顾问","validTo":"2025-01-01T00:00:00Z","note":"历史任职"}],
"contacts":[{"kind":"phone","value":"13812345678","isPrimary":true},{"kind":"email","value":"lin@example.org","label":"工作"}],
"attributes":[{"key":"城市","value":"杭州市"},{"key":"城市","value":"上海市","note":"备用"}]}`

func assertProfileSearch(t *testing.T, s *Service, ref Ref, want bool, terms ...string) {
	t.Helper()
	for _, term := range terms {
		hits, err := s.Search(term)
		must(t, err)
		count := 0
		for _, h := range hits {
			if h.Ref.ID == ref.ID {
				count++
				if h.Ref != ref {
					t.Fatal(h.Ref, ref)
				}
			}
		}
		if (count == 1) != want || count > 1 {
			t.Fatalf("%q expected %v for %v, got %+v", term, want, ref, hits)
		}
	}
}

func TestProfileSearchAndMerge(t *testing.T) {
	s := testWorkspace(t)
	p, err := s.SaveEntity(profileDraft(t, multiProfile))
	must(t, err)
	terms := []string{"迦智", "研发部", "CTO", "13812345678", "lin@example.org", "核心组", "杭州市", "第二行", "历史任职", "Lin"}
	assertProfileSearch(t, s, p.Ref, true, terms...)
	target, err := s.SaveEntity(profileDraft(t, `{"kind":"person","name":"林二","bio":"原简介","tags":["核心组","客户"],"aliases":[{"text":"Lin","source":"同事"}],"contacts":[{"kind":"phone","value":"13812345678","isPrimary":true},{"kind":"wechat","value":"wechatId"}],"attributes":[{"key":"城市","value":"杭州市"}],"affiliations":[{"organizationName":"迦智","departmentName":"研发部","title":"CTO","isCurrent":true}]}`))
	must(t, err)
	merged, err := s.MergeEntities(p.Ref, target.Ref)
	must(t, err)
	for range 2 {
		got, err := s.ResolveEntity(p.Ref.ID)
		must(t, err)
		if !reflect.DeepEqual(got, merged) || len(got.Aliases) != 4 {
			t.Fatal(got)
		}
		if got.Bio != "原简介\n\n第一行\n第二行" || len(got.Tags) != 3 || len(got.Affiliations) != 2 ||
			len(got.Contacts) != 3 || len(got.Attributes) != 2 || !got.Contacts[0].IsPrimary ||
			!got.Affiliations[0].IsCurrent || got.Affiliations[1].ValidTo == "" || got.Attributes[1].Note != "备用" {
			t.Fatal(got)
		}
		assertProfileSearch(t, s, merged.Ref, true, terms...)
		assertProfileSearch(t, s, p.Ref, false, terms...)
		must(t, s.RebuildSearch())
	}
}

func TestProfileEditAndRollback(t *testing.T) {
	s := testWorkspace(t)
	p, err := s.SaveEntity(profileDraft(t, multiProfile))
	must(t, err)
	teams, err := s.ListEntities("team")
	must(t, err)
	if len(teams) != 2 || teams[0].Name != teams[1].Name || teams[0].Ref.ID == teams[1].Ref.ID {
		t.Fatal(teams)
	}
	if _, err = s.MergeEntities(teams[0].Ref, teams[1].Ref); err == nil {
		t.Fatal("cross-organization team merge")
	}
	if err = s.DeleteObject(teams[0].Ref); err == nil {
		t.Fatal("deleted referenced team")
	}
	for _, raw := range []string{
		`{"affiliations":[{"organizationName":"回滚测试","departmentName":"部门一"},{"organizationName":"远山","departmentId":"` + teams[0].Ref.ID + `","departmentName":"错名"}]}`,
		`{"affiliations":[{"organizationName":"回滚测试","validFrom":"bad"}]}`,
		`{"contacts":[{"kind":"fax","value":"1"}]}`, `{"attributes":[{"key":"","value":"1"}]}`, `{"contacts":[{"kind":"phone","value":" "}]}`,
	} {
		d := profileDraft(t, raw)
		d.Ref = p.Ref
		d.Name = "错误"
		d.Kind = "person"
		if _, err = s.SaveEntity(d); err == nil {
			t.Fatal(raw)
		}
		got, err := s.ResolveEntity(p.Ref.ID)
		must(t, err)
		if !reflect.DeepEqual(got, p) {
			t.Fatal(got)
		}
		orgs, err := s.ListEntities("organization")
		must(t, err)
		if len(orgs) != 2 {
			t.Fatal(orgs)
		}
	}
	edit := profileDraft(t, `{"kind":"person","name":"林","bio":"编辑后","aliases":[{"text":"NewAlias"}],"contacts":[{"kind":"other","value":"newcontact"}],"attributes":[{"key":"备注","value":"新地址"}],"tags":["新标签"],"affiliations":[{"organizationName":"迦智","title":"新职位"}]}`)
	edit.Ref = p.Ref
	changed, err := s.SaveEntity(edit)
	must(t, err)
	assertProfileSearch(t, s, changed.Ref, false, "研发部", "CTO", "13812345678", "杭州市", "核心组", "第二行", "Lin")
	terms := []string{"新职位", "编辑后", "newcontact", "新地址", "新标签", "NewAlias"}
	assertProfileSearch(t, s, changed.Ref, true, terms...)
	if _, err = s.SaveEntity(edit); err == nil {
		t.Fatal("accepted stale revision")
	}
	clear := profileDraft(t, `{"kind":"person","name":"林","aliases":[],"contacts":[],"attributes":[],"tags":[],"affiliations":[]}`)
	clear.Ref = changed.Ref
	empty, err := s.SaveEntity(clear)
	must(t, err)
	must(t, s.RebuildSearch())
	assertProfileSearch(t, s, empty.Ref, false, terms...)
}

func TestProfileRelatedRenameAndMerge(t *testing.T) {
	s := testWorkspace(t)
	p, err := s.SaveEntity(profileDraft(t, multiProfile))
	must(t, err)
	list, err := s.ListEntities("person")
	must(t, err)
	if len(list) != 1 || !reflect.DeepEqual(list[0], p) {
		t.Fatal(list)
	}
	orgs, err := s.ListEntities("organization")
	must(t, err)
	if len(orgs) != 2 {
		t.Fatal(orgs)
	}
	source, target := orgs[0], orgs[1]
	source.Name = "新公司"
	source, err = s.SaveEntity(source.EntityDraft)
	must(t, err)
	cur, err := s.ResolveEntity(p.Ref.ID)
	must(t, err)
	assertProfileSearch(t, s, cur.Ref, true, "新公司")
	if _, err = s.SaveEntity(p.EntityDraft); err == nil {
		t.Fatal("accepted obsolete affiliation")
	}
	_, err = s.MergeEntities(source.Ref, target.Ref)
	must(t, err)
	teams, err := s.ListEntities("team")
	must(t, err)
	teams[1].Name = "新部门"
	dst, err := s.SaveEntity(teams[1].EntityDraft)
	must(t, err)
	_, err = s.MergeEntities(teams[0].Ref, dst.Ref)
	must(t, err)
	must(t, s.RebuildSearch())
	cur, err = s.ResolveEntity(p.Ref.ID)
	must(t, err)
	assertProfileSearch(t, s, cur.Ref, false, "新公司", "研发部")
	assertProfileSearch(t, s, cur.Ref, true, "新部门", target.Name)
}

func TestProfileIdentityAndSingleTag(t *testing.T) {
	s := testWorkspace(t)
	org, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "同名公司"})
	must(t, err)
	other, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: org.Name})
	must(t, err)
	d := EntityDraft{Kind: "person", Name: "小周", Tags: []string{"甲", "甲"}, Affiliations: []Affiliation{{OrganizationName: org.Name}}}
	if _, err = s.SaveEntity(d); err == nil {
		t.Fatal("ambiguous organization")
	}
	team, err := s.SaveEntity(EntityDraft{Kind: "team", Name: "部门", OrganizationID: org.Ref.ID})
	must(t, err)
	d.Affiliations = []Affiliation{{OrganizationID: other.Ref.ID, DepartmentID: team.Ref.ID}}
	if _, err = s.SaveEntity(d); err == nil {
		t.Fatal("accepted another organization's team")
	}
	d.Affiliations[0].OrganizationID = org.Ref.ID
	p, err := s.SaveEntity(d)
	must(t, err)
	if len(p.Tags) != 1 || p.Affiliations[0].DepartmentName != team.Name {
		t.Fatal(p)
	}
	team.OrganizationID, team.OrganizationName = other.Ref.ID, ""
	if _, err = s.SaveEntity(team.EntityDraft); err == nil {
		t.Fatal("moved linked team")
	}
	assertProfileSearch(t, s, p.Ref, true, "甲")
	must(t, s.DeleteObject(p.Ref))
	must(t, s.RebuildSearch())
	assertProfileSearch(t, s, p.Ref, false, "甲", "同名公司")
	must(t, s.DeleteObject(team.Ref))
	must(t, s.DeleteObject(org.Ref))
}

func TestProfileRollbackOnMergeFailure(t *testing.T) {
	s := testWorkspace(t)
	p, err := s.SaveEntity(profileDraft(t, multiProfile))
	must(t, err)
	target, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "独立档案"})
	must(t, err)
	_, err = s.db.Exec("CREATE TRIGGER fail_merge BEFORE UPDATE OF redirect_to ON entity BEGIN SELECT raise(ABORT,'merge fault'); END")
	must(t, err)
	if _, err = s.MergeEntities(p.Ref, target.Ref); err == nil || !strings.Contains(err.Error(), "merge fault") {
		t.Fatal(err)
	}
	for _, before := range []Entity{p, target} {
		got, err := s.ResolveEntity(before.Ref.ID)
		must(t, err)
		if !reflect.DeepEqual(got, before) {
			t.Fatal(got)
		}
	}
	assertProfileSearch(t, s, target.Ref, false, "迦智", "CTO")
	_, err = s.db.Exec("DROP TRIGGER fail_merge")
	must(t, err)
	merged, err := s.MergeEntities(p.Ref, target.Ref)
	must(t, err)
	assertProfileSearch(t, s, merged.Ref, true, "迦智", "CTO")
}

func TestProfileCallerTransaction(t *testing.T) {
	s := testWorkspace(t)
	d := profileDraft(t, multiProfile)
	failed := errors.New("later batch item failed")
	err := s.transaction(func(tx *sql.Tx) error {
		if _, err := s.saveEntity(tx, d); err != nil {
			return err
		}
		return failed
	})
	if !errors.Is(err, failed) {
		t.Fatal(err)
	}
	entities, err := s.ListEntities("")
	must(t, err)
	if len(entities) != 0 {
		t.Fatal(entities)
	}
	for _, table := range []string{"entity", "entity_alias", "entity_contact", "entity_affiliation", "entity_attribute", "entity_tag", "business_fts", "business_pair"} {
		var count int
		must(t, s.db.QueryRow("SELECT count(*) FROM "+table).Scan(&count))
		if count != 0 {
			t.Fatalf("rollback leaked %d rows in %s", count, table)
		}
	}
	p, err := s.SaveEntity(d)
	must(t, err)
	fresh, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "更新", Ref: p.Ref, Bio: p.Bio})
	must(t, err)
	assertProfileSearch(t, s, fresh.Ref, true, "迦智", "研发部", "CTO", "13812345678", "核心组", "杭州市", "Lin")
}

func TestProfileLocalSearchBoundary(t *testing.T) {
	s := testWorkspace(t)
	d := profileDraft(t, multiProfile)
	d.Name = "Local Person"
	p, err := s.SaveEntity(d)
	must(t, err)
	assertProfileSearch(t, s, p.Ref, true, "13812345678")
	c := conversation{s: s}
	prompt, err := c.prompt(ChatRequest{References: []Ref{p.Ref}, Question: "summary"})
	must(t, err)
	if len(c.result.Evidence.Objects) != 1 || c.result.Evidence.Objects[0].Snippet != "" || strings.Contains(prompt.Input, "13812345678") {
		t.Error("profile sent as implicit page evidence")
	}
	for _, q := range []string{"13812345678", "Local", "Lin"} {
		evidence, err := s.AgentEvidence(q)
		must(t, err)
		found := false
		for _, h := range evidence.Objects {
			if h.Ref == p.Ref {
				found = true
				if h.Snippet != "" {
					t.Error("profile in tool snippet")
				}
			}
		}
		if found != (q != "13812345678") {
			t.Error("agent match changed", q)
		}
	}
}
