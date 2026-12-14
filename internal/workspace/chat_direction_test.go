package workspace

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestSentinelDirection(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	p, e := d.s.SaveEntity(EntityDraft{Kind: "project", Name: "研究基地"})
	must(t, e)
	who, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "校方林某"})
	must(t, e)
	var prior []string
	var ref Ref
	for _, task := range []string{"ours", "theirs"} {
		a, b := d.person, who.Ref.ID
		from, to := "本人", "校方林某"
		if task == "theirs" {
			from, to = to, from
			a, b = b, a
		}
		c, e := d.s.SaveCommitment(CommitmentDraft{Ref: ref, PromisorID: a, PromiseeID: b, Body: "补齐附件", Status: "agreed"})
		must(t, e)
		ref = c.Ref
		_, e = d.s.LinkObjects(LinkDraft{p.Ref, c.Ref, "evidence"})
		must(t, e)
		cat, e := d.AccessCatalog()
		must(t, e)
		cat.Draft.Bindings = nil
		for _, r := range []Ref{p.Ref, who.Ref, c.Ref, {"entity", d.person, 1}} {
			cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{cat.Channel}})
		}
		v, e := d.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
		check, e := d.s.GetCommitment(c.Ref.ID)
		must(t, e)
		if check.PromisorID != a || check.PromiseeID != b {
			t.Fatal("fixture wrong")
		}
		next := d.nextLookup(t, d.plan(task, "研究基地的附件由哪边补齐？"), task+"lookup", `{"purpose":"private","scope":"project","query":"研究基地","kinds":["commitments","people"]}`)
		d.send(next)
		if !slices.Contains(next.Parts, "补齐附件") {
			t.Fatal("missing evidence", next.Parts)
		}
		if slices.Equal(prior, next.Parts) {
			t.Error("opposite promisor and promisee, identical evidence")
		}
		checkDirection(t, next.Parts, "补齐附件", from, to)
		prior = next.Parts
	}
}

func checkDirection(t *testing.T, parts []string, body, from, to string) {
	t.Helper()
	idx := slices.Index(parts, body)
	if idx < 0 {
		t.Fatal("missing commitment", parts)
	}
	for role, name := range map[string]string{"承诺方": from, "受诺方": to} {
		tag := fmt.Sprintf("来源 %d 的%s", idx+1, role)
		seen := false
		for _, part := range parts {
			if strings.Contains(part, tag) {
				if seen || !strings.HasPrefix(part, name+"（") {
					t.Fatal("wrong role", tag, parts)
				}
				seen = true
			}
		}
		if !seen {
			t.Fatal("role missing", tag, parts)
		}
	}
}

func TestProjectOppositeRolesAndDeniedName(t *testing.T) {
	t.Parallel()
	checkProjectPages(t, "", 2)
}

func TestProjectLongCommitmentPages(t *testing.T) {
	t.Parallel()
	checkProjectPages(t, strings.Repeat("合成材料", 425), 3)
}

func checkProjectPages(t *testing.T, suffix string, pages int) {
	t.Helper()
	d := identityTestDesk(t, false)
	project, e := d.s.SaveEntity(EntityDraft{Kind: "project", Name: "研究基地"})
	must(t, e)
	who, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "校方林某"})
	must(t, e)
	cat, e := d.AccessCatalog()
	must(t, e)
	refs := []Ref{project.Ref, who.Ref, {"entity", d.person, 1}}
	a, b := d.person, who.Ref.ID
	bodies := []string{"补齐附件", "检查编号", "提交申请", "核实材料", "联系会务", "反馈日期", "落实会场", "校对文字", "签署协议"}
	for i := range bodies {
		bodies[i] += suffix
		body := bodies[i]
		c, e := d.s.SaveCommitment(CommitmentDraft{PromisorID: a, PromiseeID: b, Body: body, Status: "agreed"})
		must(t, e)
		_, e = d.s.LinkObjects(LinkDraft{project.Ref, c.Ref, "evidence"})
		must(t, e)
		refs = append(refs, c.Ref)
		a, b = b, a
	}
	for _, r := range refs {
		cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{cat.Channel}})
	}
	grant := func() {
		v, e := d.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
	}
	grant()
	const query = `{"purpose":"private","scope":"project","query":"研究基地","kinds":["commitments","people"]}`
	lookup := func(task string) ChatPlan {
		return d.nextLookup(t, d.plan(task, "各自负责什么？"), task+"next", query)
	}
	seen := map[string]bool{}
	for page := 0; page < pages; page++ {
		task := fmt.Sprint("both", page)
		p := d.nextLookup(t, d.plan(task, "各自负责什么？"), task+"next", fmt.Sprintf(`{"offset":%d,`, page*8)+query[1:])
		if len(p.Parts) > 8 || p.Incomplete != (page+1 < pages) {
			t.Fatalf("page %d: %d parts, incomplete=%v; expected %d pages", page, len(p.Parts), p.Incomplete, pages)
		}
		for i, body := range bodies {
			if !slices.Contains(p.Parts, body) {
				continue
			}
			if seen[body] {
				t.Fatal("duplicate", body)
			}
			seen[body] = true
			from, to := "本人", "校方林某"
			if i%2 == 1 {
				from, to = to, from
			}
			checkDirection(t, p.Parts, body, from, to)
		}
		d.send(p)
	}
	if len(seen) != len(bodies) {
		t.Fatal("lost commitment", seen)
	}
	stale := lookup("pending")
	cat, e = d.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: "field", Part: "name", ID: who.Ref.ID, Revision: who.Ref.Revision}, AI: "deny"})
	grant()
	stale.Request.Confirmed = true
	if _, e = d.Chat(stale.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("revoked preview dispatched")
	}
	p := lookup("restricted")
	if !strings.Contains(strings.Join(p.Parts, ""), "本人（来源") || strings.Contains(strings.Join(p.Parts, ""), "校方林某") || strings.Contains(strings.Join(p.Parts, ""), who.Ref.ID) {
		t.Fatal(p.Parts)
	}
	for _, r := range p.Request.Sources {
		if r.ID == who.Ref.ID {
			t.Fatal("hidden name selected")
		}
	}
	d.send(p)
}
