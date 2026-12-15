package workspace

import (
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"maps"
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
	for i, r := range p.Request.Sources {
		if strings.HasPrefix(r.Part, "affiliation/") && !strings.Contains(p.Parts[i], fmt.Sprintf("[来源%d]", i+1)) {
			t.Fatal(p.Parts)
		}
	}
	ans := d.model(`{"organizationSource":1,"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"合成农场"},{"action":"node","label":"林甲","parent":"合成农场"},{"action":"node","label":"吴乙","parent":"合成农场"}]}}`, p)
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
	// A name-only lookup can be refined on the next authorized turn.
	// The first page does not itself support a personnel drawing.
	const namesOnly = `{"scope":"workspace","query":"青禾","kinds":["organization"]}`
	const all = `{"purpose":"private","scope":"workspace","query":"青禾"}`
	p = d.lookupTerm(t, "limited", "核对任职并绘图", namesOnly)
	if len(p.Parts) != 2 {
		t.Fatal(p.Parts)
	}
	p = d.nextLookup(t, p, "refined", all)
	if len(p.Parts) != 6 || !d.model(`{"roster":true,"organizationSource":1}`, p).Canvas {
		t.Fatal(p.Parts)
	}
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
	p = d.lookupTerm(t, "limitedAgain", "核对任职并绘图", namesOnly)
	p = d.nextLookup(t, p, "noMembers", all)
	if a := d.model(`{"roster":true,"organizationSource":1}`, p); len(p.Parts) != 2 || a.Canvas || a.Batch != nil || a.ReviewNote == "" {
		t.Fatal(p.Parts, a)
	}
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
	first, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "北岸", Aliases: []Alias{{Text: "青 禾"}, {Text: "青　禾中心"}, {Text: "已过期", ValidTo: "2020-01-01T00:00:00Z"}}})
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
	if p := query("青禾", kinds); len(p.Parts) != 0 || p.page.Matches != "" {
		t.Fatal(p.Parts)
	}
	grant()
	check := func(wantFullText int) {
		list, e := s.QueryEntities("organization", "青禾")
		must(t, e)
		global, e := s.Search("青禾")
		must(t, e)
		local, e := d.SearchChat(ChatQuery{Query: "青禾", Kinds: []string{"entity"}, States: kinds})
		must(t, e)
		p := query("青禾", kinds)
		if !strings.Contains(p.page.Matches, "组织2") {
			t.Fatal(p.page)
		}
		if len(list) != 2 || len(global) != wantFullText || len(local.Hits) != 2 || len(p.Parts) != 3 {
			t.Fatal(list, global, local, p.Parts)
		}
		for _, r := range []Ref{first.Ref, second.Ref} {
			if !slices.ContainsFunc(list, func(x Entity) bool { return x.Ref == r }) || !slices.ContainsFunc(global, func(x SearchHit) bool { return x.Ref == r }) || !slices.ContainsFunc(local.Hits, func(x ChatHit) bool { return x.Ref.ID == r.ID && x.Ref.Revision == r.Revision }) || !slices.Contains(p.Request.Sources, nameRef(r)) {
				t.Fatal("entry version mismatch", r, p.Request.Sources)
			}
		}
	}
	check(2)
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
	if !strings.Contains(p.page.Matches, "组织1") || len(p.Parts) != 3 || !strings.Contains(strings.Join(p.Parts, " "), "合作社") {
		t.Error("missing authorized edge", p.Parts)
	}
	// Only the directed relation on this page is a source for a line.
	for _, tc := range []struct {
		task, from, to string
		valid          bool
	}{
		{"forward", first.Name, second.Name, true}, {"backward", second.Name, first.Name, false},
	} {
		plan := d.lookupTerm(t, tc.task, "绘制双方关系", `{"scope":"workspace","query":"北岸","kinds":["organization","relation"]}`)
		item := fmt.Sprintf(`{"canvas":{"target":"new","title":"关系图","changes":[{"action":"heading","label":"关系图"},{"action":"node","label":"北岸"},{"action":"node","label":"青禾"},{"action":"line","label":%q,"value":%q}]}}`, tc.from, tc.to)
		ans := d.model(item, plan)
		if ans.Canvas != tc.valid || ans.RetryReview || ans.ReviewNote == "" {
			t.Fatal(tc.task, ans)
		}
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
	// The reassigned person now mentions 青禾, but is not a third organization.
	check(3)
	if p = query("新北岸", nil); strings.Contains(strings.Join(p.Parts, " "), "园艺") {
		t.Fatal(p.Parts)
	}
	if p = query("青禾", nil); !strings.Contains(strings.Join(p.Parts, " "), "采购") {
		t.Fatal(p.Parts)
	}
}

func TestIdentityAndFullText(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "西　岸", Aliases: []Alias{{Text: "西 岸中心"}, {Text: "东"}, {Text: "湾"}, {Text: "旧 名", ValidTo: "2020-01-01T00:00:00Z"}}})
	must(t, e)
	doc, e := s.SaveDocument(DocumentDraft{Title: "纪要", Markdown: "西岸的工作"})
	must(t, e)
	for _, q := range []string{"西岸", "东湾", "旧名", "东 湾"} {
		list, e := s.QueryEntities("organization", q)
		must(t, e)
		hits, e := s.Search(q)
		must(t, e)
		page, e := a.SearchChat(ChatQuery{Query: q, Kinds: []string{"document", "entity"}})
		must(t, e)
		if q == "东 湾" {
			// Full-text AND can match separate words. No individual name matched.
			if len(list) != 0 || len(hits) != 1 || hits[0].Ref != org.Ref || len(page.Hits) != 1 || page.Hits[0].Ref.ID != org.Ref.ID || page.Hits[0].identityMatch {
				t.Fatal(list, hits, page)
			}
			continue
		}
		if q == "西岸" {
			if len(list) != 1 || list[0].Ref != org.Ref || len(hits) != 2 || len(page.Hits) != 2 {
				t.Fatalf("directory=%d search=%d global=%d", len(list), len(hits), len(page.Hits))
			}
			for _, ref := range []Ref{org.Ref, doc.Ref} {
				if !slices.ContainsFunc(hits, func(h SearchHit) bool { return h.Ref == ref }) || !slices.ContainsFunc(page.Hits, func(h ChatHit) bool { return h.Ref.ID == ref.ID && h.Ref.Revision == ref.Revision }) {
					t.Fatal("missing", ref)
				}
			}
		} else if len(list)+len(hits)+len(page.Hits) != 0 {
			t.Fatal("joined independent aliases or matched expired name", q)
		}
	}
}

func TestLookupFailureIsNotEmpty(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const missing = `{"scope":"workspace","query":"未核实"}`
	empty := d.lookupTerm(t, "empty", "有几家？", missing)
	if a := d.model(`{"lookup":{"purpose":"private","scope":"workspace","query":"未核实"}}`, empty); a.Lookup || a.Text != emptyLookup || a.RetryReview {
		t.Fatal(a)
	}
	ans := d.model(`{"lookup":{"purpose":"private","scope":"workspace","query":"合成","kinds":["invalid"]}}`, d.plan("bad", "查一下"))
	if ans.Lookup || !strings.Contains(ans.ReviewNote, "查询") || ans.Batch != nil {
		t.Fatal(ans)
	}
	for i, item := range []string{
		`{"lookup":{"purpose":"private","scope":"workspace","query":"合成"},"roster":true}`,
		`{"lookup":{"purpose":"private","scope":"workspace","query":"合成"},"canvas":{"target":"new"}}`,
		`{"lookup":{"purpose":"private","scope":"workspace","query":"合成"},"items":[]}`,
		`{"canvas":{"target":"new","unknown":true}}`,
		`{"roster":true}`,
	} {
		bad := d.model(item, d.plan(fmt.Sprint("mixed", i), "绘制组织图"))
		if bad.Lookup || bad.Canvas || bad.Batch != nil || bad.ReviewNote == "" || bad.Text != "画布尚未更改。" && bad.Text != invalidLookup {
			t.Fatal(i, bad)
		}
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

func TestReferenceSearchAcrossPages(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	want := map[Ref]bool{}
	for i := range 52 {
		d, e := s.SaveDocument(DocumentDraft{Title: fmt.Sprintf("谷雨%d", i), Markdown: "合成记录"})
		must(t, e)
		want[d.Ref] = true
	}
	d, e := s.SaveDocument(DocumentDraft{Title: "正文命中", Markdown: "谷雨材料"})
	must(t, e)
	want[d.Ref] = true
	person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "参与者"})
	must(t, e)
	x, e := s.SaveExchange(ExchangeDraft{Title: "交流", Body: "谷雨记录", Participants: []string{person.Ref.ID}})
	must(t, e)
	want[x.Ref] = true
	other, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "对方"})
	must(t, e)
	promise, e := s.SaveCommitment(CommitmentDraft{PromisorID: person.Ref.ID, PromiseeID: other.Ref.ID, Body: "谷雨复核", Status: "tentative"})
	must(t, e)
	want[promise.Ref] = true
	_, e = s.db.Exec("INSERT INTO work_item VALUES('task',1,'合成计划','谷雨目标','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0)")
	must(t, e)
	want[Ref{Kind: "work_item", ID: "task", Revision: 1}] = true
	for _, term := range []string{"谷雨", "谷"} {
		q := ChatQuery{Query: term, Kinds: []string{"document", "exchange", "commitment", "work_item"}}
		global := map[Ref]bool{}

		var body ChatHit
		for {
			page, e := a.SearchChat(q)
			must(t, e)
			if page.Incomplete || q.Cursor == "" && (len(page.Hits) != 50 || page.Next == "") {
				t.Fatal("missing first page")
			}
			for _, h := range page.Hits {
				r := Ref{Kind: h.Ref.Kind, ID: h.Ref.ID, Revision: h.Ref.Revision}
				if global[r] {
					t.Fatal("duplicate", r)
				}
				global[r] = true
				if r == d.Ref {
					body = h
				}
			}
			if page.Next == "" {
				break
			}
			q.Cursor = page.Next
		}
		if !maps.Equal(want, global) || !strings.Contains(body.Snippet, "谷雨材料") {
			t.Fatal("global", len(global), body)
		}
		hits, e := s.Search(term)
		must(t, e)
		local := map[Ref]bool{}
		for _, h := range hits {
			local[h.Ref] = true
		}
		if len(hits) != len(global) || !maps.Equal(global, local) {
			t.Errorf("%s: references %d global %d", term, len(hits), len(global))
		}
		_, e = a.OpenChatHit(body.Ref, body.Locator)
		must(t, e)
		if term == "谷" {
			_, e = s.SaveDocument(DocumentDraft{Ref: d.Ref, Title: d.Title, Markdown: "替换材料"})
			must(t, e)
			if _, e = a.OpenChatHit(body.Ref, body.Locator); e == nil {
				t.Fatal("stale locator")
			}
			hits, e = s.Search(term)
			must(t, e)
			if len(hits) != len(want)-1 || slices.ContainsFunc(hits, func(h SearchHit) bool { return h.Ref.ID == d.Ref.ID }) {
				t.Fatal("stale reference")
			}
			if _, e = a.SearchChat(q); e == nil {
				t.Fatal("stale cursor")
			}
		}
	}
}

func rosterTestDesk(t *testing.T) (*identityDesk, Ref, Ref, Entity, func(...Ref)) {
	t.Helper()
	d := identityTestDesk(t, false)
	org := func(name string) Ref {
		v, err := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: name, Aliases: []Alias{{Text: "别称"}}})
		must(t, err)
		return v.Ref
	}
	west, east := org("西园"), org("东园")
	person, err := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "小林", Affiliations: []Affiliation{{OrganizationID: west.ID, Title: "园丁", IsCurrent: true}}})
	must(t, err)
	grant := func(refs ...Ref) {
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
	return d, west, east, person, grant
}
func TestRosterEvidenceChoice(t *testing.T) {
	t.Parallel()
	d, west, east, person, grant := rosterTestDesk(t)
	const filtered = `{"scope":"workspace","query":"别称","kinds":["organization","person","team","project"]}`
	const all = `{"scope":"workspace","query":"别称"}`
	const draw = `{"roster":true,"organizationSource":1}`
	grant(west, person.Ref)
	t.Run("refine", func(t *testing.T) {
		p := d.lookupTerm(t, "limitedRoster", "按单位画人员图", filtered)
		if len(p.Parts) != 2 {
			t.Fatal(p.Parts)
		}
		d.refine <- `{"item":{"lookup":{"purpose":"private","scope":"workspace","query":"别称"}}}`
		a := d.model(draw, p)
		if !a.Lookup || a.Canvas || a.Batch != nil || len(d.refine) > 0 {
			t.Fatalf("missing evidence did not allow refinement: %+v", a)
		}
		q := p.Request
		q.Task, q.LookupOf, q.Token, q.Sources = "fullRoster", q.Task, "", nil
		complete, e := d.PlanChat(q)
		must(t, e)
		if len(complete.Parts) != 4 || !d.model(draw, complete).Canvas {
			t.Fatal(complete.Parts)
		}
	})
	for i, next := range []string{
		`{"item":{"roster":true}}`,
		`{"item":{"assignment":true}}`,
		`{"item":{"lookup":{"scope":"workspace","purpose":"selected","query":"别称"}}}`,
		`{"item":{"lookup":{"scope":"workspace","purpose":"private","query":"别称"},"roster":true}}`,
	} {
		p := d.lookupTerm(t, fmt.Sprint("rejectRoster", i), "画人员图", filtered)
		d.refine <- next
		if a := d.model(draw, p); a.Canvas || a.Lookup || a.Batch != nil || a.Assignment || a.ReviewNote == "" || len(d.refine) > 0 {
			t.Fatal(i, a)
		}
	}
	grant(west, east, person.Ref)
	for _, tc := range []struct{ task, lookup, item string }{
		{"sameAlias", all, `{"roster":true}`}, {"filteredAlias", filtered, `{"roster":true}`},
		{"manualGroup", all, `{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"西园"},{"action":"node","label":"小林","parent":"西园"}]}}`},
	} {
		p := d.lookupTerm(t, tc.task, "请画其中一个单位", tc.lookup)
		a := d.model(tc.item, p)
		if a.Canvas || a.Batch != nil || a.Lookup || a.RetryReview || !strings.Contains(a.Text, "哪") {
			t.Errorf("%s silently selected a group: %+v", tc.task, a)
		}
		var count int
		must(t, d.s.db.QueryRow("SELECT count(*) FROM agent_chat_review WHERE task=? AND drawing IS NOT NULL", tc.task).Scan(&count))
		if count != 0 {
			t.Error("pending drawing for ambiguous organization")
		}
	}
	p := d.lookupTerm(t, "resolved", "画西园", `{"scope":"workspace","query":"西园"}`)
	if !d.model(draw, p).Canvas {
		t.Fatal("explicit identity rejected")
	}
}

// TestQANarrow replays a direct codesk_lookup followed by a narrower lookup.
// Only the page count changes. The user has not selected the employed match.
func TestQANarrow(t *testing.T) {
	t.Parallel()
	d, west, east, person, grant := rosterTestDesk(t)
	d.directLookup = true
	const question = "只画其中一家别称的人员图。若有重名，请先问我要哪家。"
	const all = `{"scope":"workspace","query":"别称"}`
	const roles = `{"purpose":"private","scope":"workspace","query":"别称","kinds":["affiliation"]}`
	const full = `{"purpose":"private","scope":"workspace","query":"西园"}`
	const draw = `{"roster":true}`
	const manual = `{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"西园"},{"action":"node","label":"小林","parent":"西园"}]}}`
	check := func(t *testing.T, p ChatPlan, item string) {
		t.Helper()
		a := d.model(item, p)
		var n int
		must(t, d.s.db.QueryRow("SELECT count(*) FROM agent_chat_review WHERE task=? AND drawing IS NOT NULL", p.Request.Task).Scan(&n))
		if a.Canvas || a.Lookup || a.Batch != nil || a.RetryReview || a.Text != chooseRoster || n != 0 {
			t.Errorf("unresolved target: %+v pending=%d", a, n)
		}
	}
	grant(west, east, person.Ref)
	for _, tc := range []struct{ name, query, item string }{
		{"sameTermNarrow", roles, draw}, {"manual", roles, manual}, {"modelFullName", full, draw}, {"retry", full, manual},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := d.lookupTerm(t, "show"+tc.name, question, all)
			if p.page.Organizations != 2 {
				t.Fatal(p.Parts)
			}
			q := d.nextLookup(t, p, "narrow"+tc.name, tc.query)
			if q.page.Organizations != 1 {
				t.Fatal(q.Parts)
			}
			if tc.name == "retry" {
				if a := d.model(`{"identity":{"action":"introduce","name":"无依据"}}`, q); !a.RetryReview {
					t.Fatal(a)
				}
				request := d.plan("retryDrawing", question).Request
				request.Token, request.ReviewOf = "", q.Request.Task
				var err error
				q, err = d.PlanChat(request)
				must(t, err)
			}
			check(t, q, tc.item)
		})
	}
	t.Run("roleFilterFirst", func(t *testing.T) {
		p := d.nextLookup(t, d.plan("roleFirst", question), "oneRole", roles)
		if p.page.Organizations != 1 {
			t.Fatal(p.Parts)
		}
		check(t, p, draw)
	})
	t.Run("otherAuthorizedGroup", func(t *testing.T) {
		// A manually included name can be valid evidence without being
		// the target selected by this question.
		q := d.lookupTerm(t, "westOnly", "画西园的人员图", `{"scope":"workspace","query":"西园"}`).Request
		q.Sources, q.Token = []access.Ref{nameRef(east)}, ""
		p, e := d.PlanChat(q)
		must(t, e)
		if p.page.Organizations != 1 || !slices.Contains(p.Request.Sources, nameRef(east)) {
			t.Fatal(p.Parts)
		}
		a := d.model(`{"organizationSource":2,"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"西园"},{"action":"group","label":"东园"}]}}`, p)
		if a.Canvas || a.ReviewNote == "" || a.RetryReview || a.Batch != nil {
			t.Fatal(a)
		}
	})
	t.Run("permissions", func(t *testing.T) {
		p := d.lookupTerm(t, "authorized", question, all)
		q := d.nextLookup(t, p, "onlyWest", full).Request
		q.Token, q.Sources = "", nil
		q.Audience = []string{person.Ref.ID}
		if _, e := d.PlanChat(q); e == nil || len(d.wire) != 0 {
			t.Fatal("changed audience accepted")
		}
		q.Audience = nil
		q.Excluded = []access.Ref{nameRef(east)}
		limited, e := d.PlanChat(q)
		must(t, e)
		a := d.model(draw, limited)
		if a.Canvas || a.Text == chooseRoster || a.ReviewNote == "" || strings.Contains(a.Text+a.ReviewNote+strings.Join(limited.Parts, " "), "东园") {
			t.Fatal(a)
		}
		p = d.lookupTerm(t, "beforeRevoke", question, all)
		next := d.nextLookup(t, p, "afterRevoke", full)
		grant(west, person.Ref)
		next.Request.Confirmed = true
		if _, e := d.Chat(next.Request); e == nil || len(d.wire) > 0 {
			t.Fatal("revoked lookup dispatched")
		}
	})
	t.Run("oneAuthorized", func(t *testing.T) {
		grant(west, person.Ref)
		p := d.lookupTerm(t, "showLimited", question, all)
		q := d.nextLookup(t, p, "narrowLimited", roles)
		a := d.model(fmt.Sprintf(`{"roster":true,"organizationSource":%d}`, slices.Index(q.Request.Sources, nameRef(west))+1), q)
		if !a.Canvas || p.page.Organizations != 1 || q.page.Organizations != 1 || strings.Contains(strings.Join(p.Parts, " ")+strings.Join(q.Parts, " ")+a.Text, "东园") {
			t.Fatal(a)
		}
	})
	t.Run("overlap", func(t *testing.T) {
		long, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: "西园分社", Aliases: []Alias{{Text: "别称"}}})
		must(t, e)
		second, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "小何", Affiliations: []Affiliation{{OrganizationID: long.Ref.ID, Title: "经理", IsCurrent: true}}})
		must(t, e)
		grant(west, long.Ref, person.Ref, second.Ref)
		for _, tc := range []struct{ id, question string }{{"negatedShort", "我不选西园。请画西园分社的人员图。"}, {"contrast", "请画西园分社的人员图。西园只作对照。"}} {
			t.Run(tc.id, func(t *testing.T) {
				for _, action := range []struct{ id, item string }{{"auto", draw}, {"manual", manual}} {
					p := d.lookupTerm(t, tc.id+action.id, tc.question, full)
					if p.page.Organizations != 2 || !slices.Contains(p.Request.Sources, nameRef(person.Ref)) || !slices.Contains(p.Request.Sources, nameRef(second.Ref)) {
						t.Fatal(p.Parts)
					}
					check(t, p, action.item)
					var writes int
					must(t, d.s.db.QueryRow("SELECT count(*) FROM agent_chat_board WHERE task=?", p.Request.Task).Scan(&writes))
					if writes != 0 {
						t.Fatal("ambiguous drawing committed")
					}
				}
			})
		}
		p := d.lookupTerm(t, "showOverlap", question, all)
		check(t, p, draw)
		check(t, d.lookupTerm(t, "onlyModel", question, `{"scope":"workspace","query":"西园"}`), draw)
		check(t, d.lookupTerm(t, "embedded", "画西园分社的人员图", `{"scope":"workspace","query":"西园"}`), manual)
		broad := d.lookupTerm(t, "sharedFirst", "别称有西园等机构，先核对是否重名。", all)
		check(t, d.nextLookup(t, broad, "narrowAgain", full), draw)
		for _, tc := range []struct{ id, item string }{{"typed", draw}, {"manual", manual}} {
			q := d.lookupTerm(t, "explicit"+tc.id, "我选全名为西园的组织，不是西园分社。画西园的人员图。", `{"scope":"workspace","query":"西园"}`)
			if q.page.Organizations != 2 {
				t.Fatal("page count narrowed", q.page)
			}
			item := strings.Replace(tc.item, "{", fmt.Sprintf(`{"organizationSource":%d,`, slices.Index(q.Request.Sources, nameRef(west))+1), 1)
			a := d.model(item, q)
			if !a.Canvas {
				t.Errorf("explicit full-name selection did not resolve (%s)", tc.id)
			}
		}
	})
	t.Run("pagination", func(t *testing.T) {
		refs := []Ref{west, east, person.Ref}
		for _, name := range []string{"南园", "北园", "中园"} {
			org, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: name, Aliases: []Alias{{Text: "别称"}}})
			must(t, e)
			refs = append(refs, org.Ref)
		}
		grant(refs...)
		for _, tc := range []struct{ suffix, item string }{{"Typed", draw}, {"Manual", manual}} {
			p := d.lookupTerm(t, "firstPage"+tc.suffix, question, `{"scope":"workspace","query":"别称","kinds":["organization"]}`)
			if p.page.Next != 8 || p.page.Organizations != 4 {
				t.Fatal(p.page)
			}
			last := d.nextLookup(t, p, "lastPage"+tc.suffix, `{"purpose":"private","scope":"workspace","query":"别称","kinds":["organization"],"offset":8}`)
			if last.page.Organizations != 1 || last.page.Next != 0 {
				t.Fatal(last.page)
			}
			check(t, d.nextLookup(t, last, "afterPage"+tc.suffix, full), tc.item)
		}
	})
}
