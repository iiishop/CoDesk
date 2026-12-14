package workspace

import (
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestRecentMeaning(t *testing.T) {
	t.Parallel()
	for _, q := range []string{"请复述我刚才更正姓名的原话", "请复述刚才更正姓名的原话"} {
		t.Run(q, func(t *testing.T) {
			d := identityTestDesk(t, false)
			a := d.identity(d.plan("one", "我的姓名更正为林甲"), "correct", "林甲")
			if a.Batch == nil {
				t.Fatal("missing initial card")
			}
			reviewCapture(t, d.s, *a.Batch, "apply")
			b := d.identity(d.plan("two", "我的姓名更正为林乙"), "correct", "林乙")
			if b.Batch == nil {
				t.Fatal("missing correction")
			}
			p := d.lookup(t, "show", q, "lastCorrection")
			if len(p.Context) != 1 || p.Context[0].ID != "mtwo" {
				t.Errorf("expected most recent correction, got %+v", p.Context)
			}
			if ans := d.send(p); ans.Batch != nil || ans.RetryReview {
				t.Fatal(ans)
			}
			omitted := d.lookup(t, "hide", q, "lastCorrection").Request
			omitted.Token = ""
			omitted.Memory = nil
			omitted.Excluded = []access.Ref{{Kind: "chat", ID: "mtwo"}}
			hidden, e := d.PlanChat(omitted)
			must(t, e)
			if len(hidden.Context)+len(hidden.Parts) > 0 {
				t.Fatal("excluded correction replaced", hidden)
			}
			if a := d.clarify(hidden); a.Batch != nil || !strings.Contains(a.Text, "原话") {
				t.Fatal(a)
			}
			stale := d.lookup(t, "expire", q, "lastCorrection").Request
			must(t, d.SetChatMemory("mtwo", p.Request.Channel, "forget"))
			stale.Confirmed = true
			if _, e = d.Chat(stale); e == nil || len(d.wire) != 0 {
				t.Fatal("stale request dispatched", e)
			}
			p = d.lookup(t, "repeat", q, "lastCorrection")
			ans := d.clarify(p)
			if len(p.Context)+len(p.Parts) != 0 || !strings.Contains(ans.Text, "原话") || ans.Batch != nil {
				t.Errorf("expected clarification with no replacement: context=%+v answer=%s", p.Context, ans.Text)
			}
			now := d.lookup(t, "now", "我现在叫什么？", "currentName")
			if len(now.Context) == 0 || now.Context[0].Text != "我的姓名更正为林甲" {
				t.Errorf("missing current name %+v", now.Context)
			}
			if a := d.send(now); a.Batch != nil {
				t.Fatal(a)
			}
			var batches int
			must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&batches))
			me, e := d.s.ResolveEntity(d.person)
			must(t, e)
			if batches != 2 || len(me.Aliases) != 1 || me.Aliases[0].Text != "林甲" {
				t.Fatal(batches, me.Aliases)
			}
		})
	}
}

func TestQuotationSubjectAndTime(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	first := d.identity(d.plan("one", "我的姓名更正为林甲"), "correct", "林甲")
	reviewCapture(t, d.s, *first.Batch, "apply")
	d.identity(d.plan("two", "我的姓名更正为林乙"), "correct", "林乙")
	d.identity(d.plan("other", "我叫林丙"), "introduce", "林丙")
	var before, after int
	must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&before))
	for i, tc := range []struct {
		question string
		want     string
	}{
		{"请复述刚才更正姓名的原话", "mtwo"},
		{"再说一遍刚刚纠正名字时的原话", "mtwo"},
		{"刚才更正的姓名是什么？", "mtwo"},
		{"请重复一下我上次修改姓名时说的话", "mtwo"},
		{"请复述他刚才更正姓名的原话", ""},
		{"请复述小王刚才更正姓名的原话", ""},
		{"请复述我刚才更正他姓名的原话", ""},
		{"请复述刚才那个人更正姓名的原话", ""},
		{"请复述刚才更正岗位的原话", ""},
		{"请复述前天更正姓名的原话", ""},
		{"请复述刚才的原话", "mother"},
	} {
		var p ChatPlan
		task := fmt.Sprint("quote", i)
		switch tc.want {
		case "mtwo":
			p = d.lookup(t, task, tc.question, "lastCorrection")
		case "mother":
			p = d.lookup(t, task, tc.question, "lastName")
		default:
			p = d.plan(task, tc.question)
			d.reply <- "请补充原话。"
		}
		got := ""
		if len(p.Context) > 0 {
			got = p.Context[0].ID
		}
		if len(p.Parts) != 0 || len(p.Context) > 1 || got != tc.want || got != "" && !strings.Contains(p.Context[0].Source, "非已确认事实") {
			t.Errorf("%s: %+v", tc.question, p.Context)
		}
		ans := d.send(p)
		if ans.Batch != nil || ans.RetryReview || tc.want == "" && !strings.Contains(ans.Text, "原话") {
			t.Errorf("%s: %+v", tc.question, ans)
		}
	}
	must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&after))
	me, e := d.s.ResolveEntity(d.person)
	must(t, e)
	if before != after || len(me.Aliases) != 1 || me.Aliases[0].Text != "林甲" {
		t.Fatal(before, after, me.Aliases)
	}
}
