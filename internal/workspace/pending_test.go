package workspace

import (
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestSentinelPending(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const quote = "只复述我刚才自报的姓名，不要保存。"
	first := d.identity(d.plan("first", "我叫林甲"), "introduce", "林甲")
	if first.Batch == nil {
		t.Fatal("missing personal proposal")
	}
	for _, state := range []string{"pending", "reject"} {
		if state == "reject" {
			reviewCapture(t, d.s, *first.Batch, "reject")
		}
		p := d.lookup(t, state, quote, "lastName")
		if len(p.Parts) != 0 || len(p.Context) != 1 || !strings.Contains(p.Context[0].Source, "原话") || p.Context[0].ID != "mfirst" || p.Context[0].Kind != "user" || p.Context[0].Text != "我叫林甲" {
			t.Errorf("missing or extra statement: %s %+v", state, p.Context)
		}
		if ans := d.send(p); ans.Batch != nil || ans.RetryReview {
			t.Fatal("quotation proposed a write", ans)
		}
		now := d.lookup(t, state+"now", "我现在叫什么？", "currentName")
		input, e := chatInput(now.Request.Question, now.Parts, now.Context)
		must(t, e)
		if strings.Contains(input, "林甲") {
			t.Fatal(input)
		}
		d.send(now)
		me, e := d.s.ResolveEntity(d.person)
		must(t, e)
		if len(me.Aliases) != 0 {
			t.Fatal(me.Aliases)
		}
	}
	p := d.lookup(t, "ask", quote, "lastName")
	for _, history := range []bool{false, true} {
		q := p.Request
		q.Token = ""
		q.Memory = nil
		q.IncludeHistory = history
		if history {
			q.Excluded = []access.Ref{{Kind: "chat", ID: "mfirst", Revision: 1}}
		}
		hidden, e := d.PlanChat(q)
		must(t, e)
		if len(hidden.Context)+len(hidden.Parts) != 0 {
			t.Fatal("excluded original", hidden)
		}
	}
	old := d.lookup(t, "stale", quote, "lastName")
	must(t, d.SetChatMemory("mfirst", old.Request.Channel, "forget"))
	old.Request.Confirmed = true
	if _, e := d.Chat(old.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("dispatched after forget", e)
	}
	if p := d.lookup(t, "forgot", quote, "lastName"); len(p.Context)+len(p.Parts) != 0 {
		t.Fatal("forgotten", p)
	}
}

func TestIdentityQuotationIgnoresModelStage(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	a := d.identity(d.plan("name", "本人为林某"), "introduce", "林某")
	if a.Batch == nil {
		t.Fatal(a)
	}
	p := d.lookup(t, "repeat", "我刚才说我叫什么名字？", "lastName")
	if len(p.Context) != 1 || p.Context[0].Text != "本人为林某" {
		t.Fatal(p)
	}
	if ans := d.send(p); ans.Batch != nil || ans.RetryReview || ans.Text != "收到。" {
		t.Fatal(ans)
	}
	must(t, d.SetChatMemory("mname", p.Request.Channel, "allow"))
	var e error
	d.session, e = d.SwitchChatSession(d.session, "")
	must(t, e)
	for idx, text := range []string{"我刚才说我叫什么名字？", "我的姓名现在是什么？"} {
		p = d.lookup(t, fmt.Sprint("other", idx), text, []string{"lastName", "currentName"}[idx])
		if len(p.Context)+len(p.Parts) != 0 {
			t.Fatal("cross session pending", p)
		}
	}
}

func TestNameQuotationWithoutSaving(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const original = "我叫林甲，暂不保存。"
	if a := d.identity(d.plan("noSave", original), "mention", "林甲"); a.Batch != nil || a.RetryReview {
		t.Fatal(a)
	}
	for j, text := range []string{"我刚才说过什么？", "复述我刚才自报的姓名", "我刚才说了什么？"} {
		p := d.lookup(t, fmt.Sprint("quote", j), text, []string{"lastStatement", "lastName", "lastStatement"}[j])
		if len(p.Context) != 1 || p.Context[0].Text != original {
			t.Fatal(text, p)
		}
		if ans := d.send(p); ans.Batch != nil || ans.RetryReview {
			t.Fatal(ans)
		}
	}
	p := d.lookup(t, "current", "我现在叫什么？", "currentName")
	if len(p.Context)+len(p.Parts) != 0 {
		t.Fatal("quotation became fact", p)
	}
}

func TestNameQuotationSourceRevoked(t *testing.T) {
	t.Parallel()
	for _, quote := range []string{"我刚才说我叫什么名字？", "请复述刚才更正姓名的原话"} {
		t.Run(quote, func(t *testing.T) { checkRevokedQuotation(t, quote) })
	}
}

func checkRevokedQuotation(t *testing.T, quote string) {
	d := identityTestDesk(t, false)
	earlier := d.identity(d.plan("earlier", "我叫林丙"), "introduce", "林丙")
	reviewCapture(t, d.s, *earlier.Batch, "reject")
	doc, e := d.s.SaveDocument(DocumentDraft{Title: "合成", Markdown: "合成提示"})
	must(t, e)
	set := func(allow bool) {
		cat, e := d.AccessCatalog()
		must(t, e)
		cat.Draft.Bindings = nil
		if allow {
			cat.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}, AI: "models", Models: []string{cat.Channel}}}
		}
		v, e := d.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
	}
	set(true)
	statement := "我叫林甲"
	if strings.Contains(quote, "更正") {
		statement = "我的姓名更正为林甲"
	}
	q := d.plan("first", statement).Request
	q.Token = ""
	q.Sources = []access.Ref{{Kind: "paragraph", ID: doc.Ref.ID, Revision: doc.Ref.Revision, Part: "1"}}
	p, e := d.PlanChat(q)
	must(t, e)
	if len(p.Parts) != 1 || d.identity(p, "correct", "林甲").Batch == nil {
		t.Fatal(p)
	}

	ready := d.lookup(t, "show", quote, "lastName")
	if len(ready.Context) != 1 {
		t.Fatal(ready)
	}
	set(false)
	ready.Request.Confirmed = true
	if _, e = d.Chat(ready.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("stale preview dispatched", e)
	}
	hidden := d.lookup(t, "hidden", quote, "lastName")
	if len(hidden.Context)+len(hidden.Parts) != 0 {
		t.Fatal(hidden)
	}
	if a := d.clarify(hidden); a.Batch != nil || !strings.Contains(a.Text, "原话") {
		t.Fatal(a)
	}
}
