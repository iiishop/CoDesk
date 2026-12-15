package workspace

import (
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

// Replay the failed answer phase through Pi and the same authorization and
// history path used by automatic workspace lookups.
func TestPrivateEvidencePi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	var refs []Ref
	for _, name := range []string{"东园", "西园"} {
		org, err := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: name, Aliases: []Alias{{Text: "春分"}}})
		must(t, err)
		refs = append(refs, org.Ref)
	}
	for _, name := range []string{"甲", "乙"} {
		p, err := d.s.SaveEntity(EntityDraft{Kind: "person", Name: name, Affiliations: []Affiliation{{OrganizationID: refs[1].ID, Title: name + "岗", IsCurrent: true}}})
		must(t, err)
		refs = append(refs, p.Ref)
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
	const lookup = `{"scope":"workspace","query":"春分"}`
	answer := func(p ChatPlan, reply string) string {
		t.Helper()
		d.reply <- reply
		a := d.send(p)
		if a.Canvas || a.Batch != nil || a.Lookup || a.ReviewNote != "" {
			t.Fatal(a)
		}
		return a.Text
	}
	for i, bad := range []string{"东园和西园共两家[来源2]。", "西园是一个成员，甲和乙任职[来源1]。"} {
		p := d.lookupTerm(t, fmt.Sprint("bad", i), "核实春分", lookup)
		if got := answer(p, bad); got == bad || strings.Contains(got, "[来源") {
			t.Errorf("unverified prose published: %s", got)
		}
	}
	p := d.lookupTerm(t, "count", "这个简称指哪些单位？", lookup)
	got := answer(p, `{\"answer\":\"organizations\"}`)
	for _, want := range []string{"2 家组织", "东园[来源1]（别名春分[来源2]）", "西园[来源3]（别名春分[来源4]）"} {
		if !strings.Contains(got, want) || strings.Contains(got, "岗") || strings.Count(got, "[来源") != 4 {
			t.Errorf("missing or unrelated count evidence: %s", got)
		}
	}
	p = d.lookupTerm(t, "jobs", "核实西园的人员", `{"scope":"workspace","query":"西园"}`)
	got = answer(p, `{\"answer\":\"roles\"}`)
	if strings.Count(got, "[来源") != 2 {
		t.Errorf("job coverage: %s", got)
	}
	for i, r := range p.Request.Sources {
		if strings.HasPrefix(r.Part, "affiliation/") {
			name := "甲"
			if r.ID == refs[3].ID {
				name = "乙"
			}
			if !strings.Contains(got, fmt.Sprintf("%s在西园现任%s岗[来源%d]", name, name, i+1)) {
				t.Errorf("incorrect assignment: %s", got)
			}
		}
	}
	grant(refs[:2])
	for i, reply := range []string{"成员和职务依据是春分[来源2]。", `{\"answer\":\"roles\"}`} {
		p = d.lookupTerm(t, fmt.Sprint("unknown", i), "核实春分的现任和职务", lookup)
		if got = answer(p, reply); got != "现任成员和职务尚未核实。" {
			t.Errorf("name used as employment proof: %s", got)
		}
	}
}

func TestEvidenceEmptyPagePi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	p := d.lookupTerm(t, "none", "核实在职情况", `{"scope":"workspace","query":"春分"}`)
	d.reply <- "Next offset=end. Gap=false. [来源1]"
	if got := d.send(p); got.Text != emptyLookup || got.Lookup || got.Canvas || got.Batch != nil {
		t.Fatalf("ungrounded answer: %+v", got)
	}
}

func TestEvidencePageBoundaries(t *testing.T) {
	s := testWorkspace(t)
	org, err := s.SaveEntity(EntityDraft{Kind: "organization", Name: "青苗"})
	must(t, err)
	person, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "青苗", Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, Title: "财务", IsCurrent: true}}})
	must(t, err)
	// Names alone cannot distinguish the person from the organization.
	role := nameRef(person.Ref)
	must(t, s.db.QueryRow("SELECT 'affiliation/'||rowid FROM entity_affiliation WHERE entity_id=?", person.Ref.ID).Scan(&role.Part))
	refs := []access.Ref{nameRef(person.Ref), role, nameRef(org.Ref), {Kind: "paragraph", ID: "d", Revision: 1, Part: "1"}}
	parts := []string{"青苗", "现任 · 财务", "青苗", "文档正文"}
	for _, tc := range []struct {
		name, answer, want string
		count, n           int
	}{
		{"organization", `{"answer":"organizations"}`, "本页匹配到 1 家组织。\n青苗[来源3]", 1, 4},
		{"countAndRoles", `{"answer":"organizationsAndRoles"}`, "本页匹配到 1 家组织。\n青苗[来源3]\n青苗在青苗现任财务[来源2]。", 1, 4},
		{"countOnly", `{"answer":"organizations","includeRoles":true}`, "本页匹配到 1 家组织。\n青苗[来源3]", 1, 4},
		{"badCombinedCount", `{"answer":"organizationsAndRoles","count":2}`, unknownEvidence, 1, 4},
		{"both", `{"answer":"both"}`, "本页匹配到 1 家组织。\n青苗[来源3]\n青苗在青苗现任财务[来源2]。", 1, 4},
		// An unsolicited model bibliography cannot add, replace or remove
		// the typed evidence selected by the host.
		{"untrustedCitations", `{"answer":"organizations","sources":[{"source":2,"text":"伪造"}]}`, "本页匹配到 1 家组织。\n青苗[来源3]", 1, 4},
		{"wrongRoleSource", `{"answer":"roles","sources":[1,4,999]}`, "青苗在青苗现任财务[来源2]。", 1, 4},
		{"badQuoteShape", `{"answer":"quotes","sources":[{"source":4}]}`, unknownEvidence, 1, 4},
		{"wrongCount", `{"answer":"organizations"}`, unknownEvidence, 2, 4},
		{"incompleteEdge", `{"answer":"roles"}`, unknownRoles, 0, 2},
		{"clarify", `{"answer":"clarify"}`, "本页匹配到 1 家组织。\n青苗[来源3]\n请提供你指的组织全名。", 1, 4},
		{"nonEntity", `{"answer":"quotes","sources":[4]}`, "「文档正文」[来源4]", 1, 4},
		{"outOfBounds", `{"answer":"quotes","sources":[4,5]}`, unknownEvidence, 1, 4},
		{"duplicate", `{"answer":"quotes","sources":[4,4]}`, unknownEvidence, 1, 4},
		{"wrongType", `{"answer":"quotes","sources":[2]}`, unknownEvidence, 1, 4},
		{"modelLabels", `{"answer":"organizations","count":1,"names":["伪造"],"sources":[1]}`, "本页匹配到 1 家组织。\n青苗[来源3]", 1, 4},
		{"modelCount", `{"answer":"organizations","count":6}`, unknownEvidence, 1, 4},
		{"unknown", `{"answer":"bogus"}`, unknownEvidence, 1, 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, e := s.evidenceAnswer(tc.answer, modelLookup{Scope: "workspace", Query: "青苗"}, lookupPage{Organizations: tc.count}, refs[:tc.n], parts[:tc.n])
			must(t, e)
			if got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
	// A manually supplied role need not belong to a lookup hit.
	got, err := s.evidenceAnswer(`{"answer":"roles"}`, modelLookup{Scope: "workspace", Query: "其他"}, lookupPage{}, refs, parts)
	must(t, err)
	if got != unknownRoles {
		t.Errorf("unrelated role: %s", got)
	}
	for _, tc := range []struct {
		offset int
		page   lookupPage
	}{{8, lookupPage{}}, {0, lookupPage{Next: 8}}, {0, lookupPage{Gap: true}}} {
		got, err := s.evidenceAnswer(`{"answer":"roles"}`, modelLookup{Scope: "workspace", Query: "青苗", Offset: tc.offset}, tc.page, refs, parts)
		must(t, err)
		if !strings.Contains(got, "财务[来源2]") || !strings.Contains(got, "仅列出本页结果") {
			t.Error(got)
		}
	}
}

func TestEvidenceAnswerToolPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	org, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: "合成农场", Aliases: []Alias{{Text: "青禾"}}})
	must(t, e)
	person, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "甲", Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, Title: "园艺师", IsCurrent: true}}})
	must(t, e)
	c, e := d.AccessCatalog()
	must(t, e)
	for _, r := range []Ref{org.Ref, person.Ref} {
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{c.Channel}})
	}
	v, e := d.PreviewAccess(c.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	for _, tc := range []struct{ choice, want string }{
		{"organizations", "本页匹配到 1 家组织。\n合成农场[来源1]（别名青禾[来源2]）"},
		{"roles", "甲在合成农场现任园艺师[来源3]。"},
		{"organizationsAndRoles", "本页匹配到 1 家组织。\n合成农场[来源1]（别名青禾[来源2]）\n甲在合成农场现任园艺师[来源3]。"},
		{"unverified", emptyLookup},
	} {
		term := "青禾"
		if tc.choice == "unverified" {
			term = "空结果"
		}
		p := d.lookupTerm(t, tc.choice, "请核实", `{"scope":"workspace","query":"`+term+`"}`)
		d.respond <- fixtureTool{"codesk_answer", `{"answer":"` + tc.choice + `"}`}
		a := d.send(p)
		if a.Text != tc.want || a.Canvas || a.Lookup || a.Batch != nil || a.ReviewNote != "" {
			t.Errorf("%s: %+v", tc.choice, a)
		}
	}
}
