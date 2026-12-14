package workspace

import (
	"fmt"
	"strings"
	"testing"
)

func (d *identityDesk) model(item string, p ChatPlan) ChatAnswer {
	if item != "" {
		d.respond <- `{"item":` + item + `}`
	}
	return d.send(p)
}
func (d *identityDesk) lookup(t *testing.T, task, question, scope string) ChatPlan {
	t.Helper()
	return d.lookupTerm(t, task, question, `{"scope":"`+scope+`"}`)
}
func (d *identityDesk) identity(p ChatPlan, action, name string) ChatAnswer {
	return d.model(`{"identity":{"action":"`+action+`","name":"`+name+`"}}`, p)
}
func (d *identityDesk) clarify(p ChatPlan) ChatAnswer {
	d.reply <- "请补充原话。"
	return d.send(p)
}
func (d *identityDesk) lookupTerm(t *testing.T, task, question, item string) ChatPlan {
	t.Helper()
	p := d.plan("ask"+task, question)
	if len(p.Parts)+len(p.Context) > 0 {
		t.Fatal("preselected", p)
	}
	a := d.model(`{"lookup":{"purpose":"private",`+item[1:]+`}`, p)
	if !a.Lookup || a.Batch != nil || a.Canvas || a.Text != "收到。" {
		t.Fatal(a)
	}
	q := p.Request
	q.Token = ""
	q.LookupOf = q.Task
	q.Task = task
	next, e := d.PlanChat(q)
	must(t, e)
	if len(d.wire) > 0 || next.Request.Token == "" {
		t.Fatal("implicit dispatch")
	}
	return next
}
func TestModelOwnsTurn(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const text = "我的姓名更正为林乙"
	if a := d.send(d.plan("none", text)); a.Batch != nil || a.Text != "收到。" {
		t.Fatal("host fabricated suggestion", a)
	}
	a := d.model(`{"identity":{"action":"correct","name":"林乙"}}`, d.plan("correction", text))
	if a.Batch == nil {
		t.Fatal(a)
	}
	for i, q := range []string{"我刚才更正姓名时是怎么说的？", "我刚才改名字时是怎么说的？", "我刚才改名字的原话是什么？", "请复述刚才更正姓名的原话"} {
		p := d.lookup(t, fmt.Sprint("resolve", i), q, "lastCorrection")
		if len(p.Context) != 1 || p.Context[0].ID != "mcorrection" || !strings.Contains(p.Context[0].Source, "非已确认事实") {
			t.Fatal(p)
		}
		if ans := d.send(p); ans.Batch != nil {
			t.Fatal(ans)
		}
	}
}
