package workspace

import (
	"github.com/iiishop/CoDesk/internal/access"
	"slices"
	"strings"
	"testing"
)

func TestFactLookupPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	org, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: "合成农场", Aliases: []Alias{{Text: "青禾"}, {Text: "青禾农场"}}})
	must(t, e)
	project, e := d.s.SaveEntity(EntityDraft{Kind: "project", Name: "种植试点", Aliases: []Alias{{Text: "育苗"}}})
	must(t, e)
	refs := []Ref{org.Ref, project.Ref}
	for _, name := range []string{"林甲", "吴乙"} {
		p, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: name, Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, Title: name + "岗", IsCurrent: true, Note: "NEVER_NOTE"}, {OrganizationID: org.Ref.ID, Title: "NEVER_OLD"}}})
		must(t, e)
		refs = append(refs, p.Ref)
	}
	for range 3 {
		ex, e := d.s.SaveExchange(ExchangeDraft{Title: "合成交流", Body: "内部纪要", Participants: []string{refs[2].ID, refs[3].ID}})
		must(t, e)
		refs = append(refs, ex.Ref)
	}
	grant := func(refs []Ref) {
		c, e := d.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		for _, r := range refs {
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{c.Channel}})
		}
		v, e := d.PreviewAccess(c.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
	}
	grant(refs)
	local, e := d.SearchChat(ChatQuery{Query: "青禾", Kinds: []string{"entity"}, States: []string{"organization"}})
	must(t, e)
	if len(local.Hits) != 1 || local.Hits[0].Ref.ID != org.Ref.ID {
		t.Error("alias missing from entity search", local)
	}
	const lookup = `{"scope":"workspace","query":"青禾"}`
	p := d.lookupTerm(t, "draw", "在画布上画出青禾的组织架构", lookup)
	t.Log(p.Request.Sources, p.Parts)
	body := strings.Join(p.Parts, " ")
	if !strings.Contains(body, "合成农场") || !strings.Contains(body, "林甲岗") || !strings.Contains(body, "吴乙岗") || strings.Contains(body, "NEVER") || p.Incomplete {
		t.Fatal("missing or unsafe roster", body)
	}
	ans := d.model(`{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"合成农场"},{"action":"node","label":"林甲","parent":"合成农场"},{"action":"node","label":"吴乙","parent":"合成农场"}]}}`, p)
	if len(p.Request.Sources) != 6 || !slices.Contains(p.Request.Sources, nameRef(org.Ref)) {
		t.Fatal(p.Request.Sources)
	}
	if !ans.Canvas || ans.RetryReview {
		t.Fatal(ans)
	}
	p = d.lookupTerm(t, "count", "有几家青禾？", `{"scope":"workspace","query":"青禾","kinds":["organization"]}`)
	if len(p.Parts) != 2 || p.Incomplete {
		t.Fatal(p.Parts)
	}
	d.send(p)
	p = d.lookupTerm(t, "again", "组织里不是有一个吗？", lookup)
	if !strings.Contains(strings.Join(p.Parts, " "), "林甲岗") {
		t.Fatal(p.Parts)
	}
	d.send(p)
	p = d.lookupTerm(t, "stale", "请再次查青禾", lookup)
	grant(refs[:2])
	p.Request.Confirmed = true
	if _, e = d.Chat(p.Request); e == nil || len(d.wire) > 0 {
		t.Fatal("revoked dispatch")
	}
	p = d.lookupTerm(t, "revoked", "查青禾人员", lookup)
	if len(p.Parts) != 2 {
		t.Fatal(p.Parts)
	}
	d.send(p)
	p = d.lookupTerm(t, "other", "育苗的进度", `{"scope":"project","query":"育苗","kinds":["work"]}`)
	if !strings.Contains(strings.Join(p.Parts, " "), "种植试点") {
		t.Fatal(p.Parts)
	}
	d.send(p)
}

func TestFactIdentityChanges(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	s := d.s
	first, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "北岸", Aliases: []Alias{{Text: "青禾"}, {Text: "青禾中心"}, {Text: "已过期", ValidTo: "2020-01-01T00:00:00Z"}}})
	must(t, e)
	second, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "青禾"})
	must(t, e)
	person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "丙某", Affiliations: []Affiliation{{OrganizationID: first.Ref.ID, Title: "园艺", IsCurrent: true}, {OrganizationID: first.Ref.ID, Title: "NEVER_FUTURE", IsCurrent: true, ValidFrom: "2099-01-01T00:00:00Z"}}})
	must(t, e)
	relation, e := s.SaveOrganizationRelation(OrganizationRelationDraft{Source: first.Ref, Target: second.Ref, Forward: "合作社", Reverse: "联营方"})
	must(t, e)
	grant := func(deny ...access.Ref) {
		c, e := d.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		for _, r := range []Ref{first.Ref, second.Ref, person.Ref, {"relation", relation.ID, relation.Revision}} {
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{c.Channel}})
		}
		for _, r := range deny {
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "deny"})
		}
		v, e := d.PreviewAccess(c.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
	}
	query := func(term string, kinds []string, excluded ...access.Ref) ChatPlan {
		q := d.plan("check", "合成查证").Request
		q.Token = ""
		q.Excluded = excluded
		lookupFixture(t, s, &q, modelLookup{Scope: "workspace", Query: term, Kinds: kinds})
		p, e := d.PlanChat(q)
		must(t, e)
		if p.Incomplete || strings.Contains(strings.Join(p.Parts, " "), "NEVER") {
			t.Fatal(p.Parts)
		}
		return p
	}
	kinds := []string{"organization"}
	if p := query("青禾", kinds); len(p.Parts) != 0 {
		t.Fatal(p.Parts)
	}
	grant()
	check := func() {
		list, e := s.QueryEntities("organization", "青禾")
		must(t, e)
		global, e := s.Search("青禾")
		must(t, e)
		local, e := d.SearchChat(ChatQuery{Query: "青禾", Kinds: []string{"entity"}, States: kinds})
		must(t, e)
		p := query("青禾", kinds)
		if len(list) != 2 || len(local.Hits) != 2 || len(p.Parts) != 3 {
			t.Fatal(list, local, p.Parts)
		}
		for _, r := range []Ref{first.Ref, second.Ref} {
			if !slices.ContainsFunc(list, func(x Entity) bool { return x.Ref == r }) || !slices.ContainsFunc(global, func(x SearchHit) bool { return x.Ref == r }) || !slices.ContainsFunc(local.Hits, func(x ChatHit) bool { return x.Ref.ID == r.ID && x.Ref.Revision == r.Revision }) || !slices.Contains(p.Request.Sources, nameRef(r)) {
				t.Fatal("entry version mismatch", r, p.Request.Sources)
			}
		}
	}
	check()
	if p := query("北岸", kinds); len(p.Parts) != 1 || p.page.Single != "organization" {
		t.Fatal(p.Parts, p.page)
	}
	catalog, e := d.AccessCatalog()
	must(t, e)
	aliases := 0
	for _, item := range catalog.Items {
		if item.Ref.ID == first.Ref.ID && item.Selectable && strings.HasPrefix(item.Ref.Part, "alias/") {
			aliases++
		}
	}
	if aliases != 2 {
		t.Error("expired alias still selectable", aliases)
	}
	if p := query("已过期", kinds); len(p.Parts) > 0 {
		t.Fatal(p.Parts)
	}
	p := query("北岸", []string{"organization", "relation"})
	if len(p.Parts) != 3 || !strings.Contains(strings.Join(p.Parts, " "), "合作社") {
		t.Error("missing authorized edge", p.Parts)
	}
	p = query("北岸", nil)
	if !strings.Contains(strings.Join(p.Parts, " "), "园艺") {
		t.Fatal(p.Parts)
	}
	role := slices.IndexFunc(p.Request.Sources, func(r access.Ref) bool { return strings.HasPrefix(r.Part, "affiliation/") })
	if role < 0 {
		t.Fatal("no role source")
	}
	for _, deny := range []access.Ref{nameRef(person.Ref), nameRef(first.Ref), p.Request.Sources[role]} {
		p = query("北岸", nil, deny)
		if strings.Contains(strings.Join(p.Parts, " "), "园艺") {
			t.Fatal("excluded", p.Parts)
		}
		grant(deny)
		if p = query("北岸", nil); strings.Contains(strings.Join(p.Parts, " "), "园艺") {
			t.Fatal("blocked", p.Parts)
		}
		grant()
	}
	stale := query("北岸", nil)
	first.Name = "新北岸"
	first, e = s.SaveEntity(first.EntityDraft)
	must(t, e)
	person, e = s.ResolveEntity(person.Ref.ID)
	must(t, e)
	person.Affiliations = []Affiliation{{OrganizationID: second.Ref.ID, Title: "采购", IsCurrent: true}}
	person, e = s.SaveEntity(person.EntityDraft)
	must(t, e)
	stale.Request.Confirmed = true
	if _, e = d.Chat(stale.Request); e == nil || len(d.wire) > 0 {
		t.Fatal("stale lookup dispatched")
	}
	grant()
	check()
	if p = query("新北岸", nil); strings.Contains(strings.Join(p.Parts, " "), "园艺") {
		t.Fatal(p.Parts)
	}
	if p = query("青禾", nil); !strings.Contains(strings.Join(p.Parts, " "), "采购") {
		t.Fatal(p.Parts)
	}
}

func TestLookupFailureIsNotEmpty(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	ans := d.model(`{"lookup":{"purpose":"private","scope":"workspace","query":"合成","kinds":["invalid"]}}`, d.plan("bad", "查一下"))
	if ans.Lookup || !strings.Contains(ans.ReviewNote, "查询") || ans.Batch != nil {
		t.Fatal(ans)
	}
	ans = d.model(`{"identity":{"action":"introduce","name":"无依据"}}`, d.plan("invalid", "无关"))
	if !ans.RetryReview || !strings.Contains(ans.ReviewNote, "整理") {
		t.Fatal(ans)
	}
}

func TestFactAudienceAndMemoryPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	org, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: "谷雨农场"})
	must(t, e)
	who, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "合成员工", Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, Title: "私人职位", IsCurrent: true}}})
	must(t, e)
	doc, e := d.s.SaveDocument(DocumentDraft{Title: "合成记录", Markdown: "谷雨共享材料"})
	must(t, e)
	cat, e := d.AccessCatalog()
	must(t, e)
	ids := []string{d.person}
	for _, r := range []Ref{org.Ref, doc.Ref, who.Ref} {
		b := AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{cat.Channel}}
		if r != who.Ref {
			b.Override = &ids
		}
		cat.Draft.Bindings = append(cat.Draft.Bindings, b)
	}
	v, e := d.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	d.send(d.plan("seed", "谷雨私人原话"))
	const request = `{"scope":"workspace","query":"谷雨","history":"谷雨","kinds":["affiliation","paragraph"]}`
	p := d.lookupTerm(t, "personal", "查证甲", request)
	if len(p.Context) != 1 || !strings.Contains(strings.Join(p.Parts, " "), "私人职位") || !slices.Contains(p.Parts, "谷雨共享材料") {
		t.Fatal(p.Parts, p.Context)
	}
	d.send(p)
	q := d.plan("shared", "查证乙").Request
	q.Token = ""
	q.Audience = ids
	p, e = d.PlanChat(q)
	must(t, e)
	p = d.nextLookup(t, p, "common", `{"purpose":"selected",`+request[1:])
	if !slices.Equal(p.Parts, []string{"谷雨共享材料"}) || len(p.Context) > 0 || p.Incomplete {
		t.Fatal(p.Parts, p.Context)
	}
	d.send(p)
	must(t, d.SetChatMemory("mseed", cat.Channel, "forget"))
	p = d.lookupTerm(t, "forgotten", "查证丙", request)
	if len(p.Context) != 0 || !strings.Contains(strings.Join(p.Parts, " "), "私人职位") {
		t.Fatal(p.Parts, p.Context)
	}
	d.send(p)
}
