package workspace

import (
	"slices"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestChatWorkTitleLookup(t *testing.T) {
	d := identityTestDesk(t, false)
	const title = "北岸样机归还"
	for _, row := range [][]string{{"north", title, "仓库B区"}, {"other", "南岸归还", "北岸样机归还相关的仓库C区"}, {"twin", title, "仓库D区"}} {
		_, e := d.s.db.Exec("INSERT INTO work_item VALUES(?,1,?,?,'验收私注',NULL,'todo','medium','','',0)", row[0], row[1], row[2])
		must(t, e)
	}
	grant := func(goal, twin bool) {
		c, e := d.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = nil
		for _, item := range c.Items {
			r := item.Ref
			if r.Kind != "work_item" && r.Kind != "work_field" || r.ID == "twin" && !twin {
				continue
			}
			if r.ID == "north" && r.Part == "goal" && !goal {
				c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "deny"})
				continue
			}
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}})
		}
		p, e := d.PreviewAccess(c.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(p.Token))
	}
	lookup := func(task string, excluded ...access.Ref) ChatPlan {
		q := d.plan(task, "另外帮我查一下工作事项「北岸样机归还」，要去仓库哪个区？").Request
		q.Token = ""
		q.Excluded = excluded
		lookupFixture(t, d.s, &q, modelLookup{Scope: "workspace", Query: title})
		p, e := d.PlanChat(q)
		must(t, e)
		return p
	}
	goal := access.Ref{Kind: "work_field", ID: "north", Revision: 1, Part: "goal"}
	check := func(p ChatPlan, want bool) {
		t.Helper()
		if slices.Contains(p.Request.Sources, goal) != want || slices.Contains(p.Parts, "来源2：仓库B区") != want {
			t.Errorf("goal wanted %v: %+v %q", want, p.Request.Sources, p.Parts)
		}
		for _, ref := range p.Request.Sources {
			if ref.ID != "north" || ref.Part == "acceptance" {
				t.Errorf("unrelated material %+v", ref)
			}
		}
	}
	grant(true, false)
	named := lookup("named")
	check(named, true)
	d.reply <- `{\"answer\":\"quotes\",\"sources\":[2]}`
	ans := d.send(named)
	wire := strings.Join(named.Parts, " ")
	if ans.Text != "「仓库B区」[来源2]" || !strings.Contains(wire, "来源1：北岸样机归还") || !strings.Contains(wire, "来源2：仓库B区") || strings.Contains(*d.lastTools.Load(), "codesk_lookup") {
		t.Errorf("unbound answer %q %s", ans.Text, wire)
	}
	d.reply <- "仓库B区[来源1]"
	if wrong := d.send(lookup("wrong")); wrong.Text != unknownEvidence {
		t.Errorf("unchecked citation %q", wrong.Text)
	}
	check(lookup("omit", goal), false)
	p := lookup("old")
	grant(false, false)
	p.Request.Confirmed = true
	if _, e := d.Chat(p.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("revoked preview survived")
	}
	check(lookup("revoked"), false)
	grant(true, true)
	p = lookup("ambiguous")
	if p.Clarification == "" || p.Request.Token != "" || len(p.Parts) > 0 {
		t.Errorf("expected disambiguation, got %q", p.Parts)
	}
}
