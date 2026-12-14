package workspace

import (
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestR4Address(t *testing.T) {
	t.Parallel()
	for _, stage := range []bool{false, true} {
		t.Run(fmt.Sprint(stage), func(t *testing.T) {
			d := identityTestDesk(t, stage)
			for i, q := range []string{"我叫陈总", "我叫陈工", "本人叫周工", "本人为王工"} {
				a := d.send(d.plan(fmt.Sprint("case", i), q))
				if a.Batch != nil || a.RetryReview != stage || a.Text != "收到。" {
					t.Errorf("%s batch=%t note=%q", q, a.Batch != nil, a.ReviewNote)
				}
			}
			var count int
			must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&count))
			if count != 0 {
				t.Fatalf("unexpected reviews %d", count)
			}
			a := d.identity(d.plan("explicit", "我的姓名是陈工"), "introduce", "陈工")
			if a.Batch == nil {
				t.Fatal("missing explicit")
			}
			reviewCapture(t, d.s, *a.Batch, "apply")
			me, e := d.s.ResolveEntity(d.person)
			must(t, e)
			if len(me.Aliases) != 1 || me.Aliases[0].Text != "陈工" {
				t.Fatal(me.Aliases)
			}
			t.Log("explicit applied")
		})
	}
}

func TestR4Recent(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	old := d.identity(d.plan("old", "我叫林甲"), "introduce", "林甲")
	reviewCapture(t, d.s, *old.Batch, "reject")
	latest := d.identity(d.plan("latest", "姓名更正为林乙"), "correct", "林乙")
	reviewCapture(t, d.s, *latest.Batch, "apply")
	const q = "只复述我刚才自报的姓名，不要保存。"
	p := d.lookup(t, "before", q, "lastName")
	if len(p.Context) != 1 || p.Context[0].ID != "mlatest" {
		t.Fatal(p.Context)
	}
	must(t, d.SetChatMemory("mlatest", p.Request.Channel, "forget"))
	after := d.lookup(t, "after", q, "lastName")
	answer := d.clarify(after)
	if answer.Batch != nil || !strings.Contains(answer.Text, "原话") || strings.Contains(answer.Text, "林") {
		t.Fatal(answer)
	}
	if len(after.Context) != 0 {
		t.Errorf("fallback after forget: %+v", after.Context)
	}
}

func TestR4CorrectionAnchor(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const question = "请复述我刚才更正姓名的原话"
	first := d.identity(d.plan("first", "我的姓名更正为林戊"), "correct", "林戊")
	reviewCapture(t, d.s, *first.Batch, "reject")
	second := d.identity(d.plan("second", "姓名更正为林己"), "correct", "林己")
	if second.Batch == nil {
		t.Fatal(second)
	}
	for _, step := range []string{"pending", "rejected", "later"} {
		if step == "rejected" {
			reviewCapture(t, d.s, *second.Batch, "reject")
		}
		if step == "later" {
			d.identity(d.plan("other", "我的姓名是林庚"), "introduce", "林庚")
		}
		p := d.lookup(t, step, question, "lastCorrection")
		if len(p.Context) != 1 || p.Context[0].ID != "msecond" || p.Context[0].Text != "姓名更正为林己" || len(p.Parts) > 0 {
			t.Fatal(p)
		}
		if ans := d.send(p); ans.Batch != nil {
			t.Fatal(ans)
		}
	}
	old := d.lookup(t, "pre", question, "lastCorrection")
	q := old.Request
	q.Token = ""
	q.Memory = nil
	q.Task = "omit"
	q.Excluded = []access.Ref{{Kind: "chat", ID: "msecond"}}
	omit, e := d.PlanChat(q)
	must(t, e)
	if len(omit.Context)+len(omit.Parts) > 0 {
		t.Fatal(omit)
	}
	if a := d.clarify(omit); a.Batch != nil || !strings.Contains(a.Text, "原话") {
		t.Fatal(a)
	}
	stale := d.lookup(t, "stale", question, "lastCorrection")
	must(t, d.SetChatMemory("msecond", stale.Request.Channel, "forget"))
	stale.Request.Confirmed = true
	if _, e := d.Chat(stale.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("stale quote sent", e)
	}
	after := d.lookup(t, "forgot", question, "lastCorrection")
	if len(after.Context)+len(after.Parts) != 0 {
		t.Fatal("fallback", after)
	}
	if ans := d.clarify(after); ans.Batch != nil || !strings.Contains(ans.Text, "原话") {
		t.Fatal(ans)
	}
}

func TestR4CorrectionNoSaving(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	const text = "我的姓名更正为林辛，暂不保存。"
	if a := d.identity(d.plan("latest", text), "mentionCorrection", "林辛"); a.Batch != nil || a.RetryReview {
		t.Fatal(a)
	}
	p := d.lookup(t, "repeat", "请复述我刚才更正姓名的原话", "lastCorrection")
	if len(p.Context) != 1 || p.Context[0].Text != text || p.Context[0].Source == "" {
		t.Fatal(p)
	}
	if a := d.send(p); a.Batch != nil || a.RetryReview {
		t.Fatal(a)
	}
	now := d.lookup(t, "current", "我现在叫什么？", "currentName")
	if len(now.Context)+len(now.Parts) != 0 {
		t.Fatal(now)
	}
}

func TestR4ExplicitIntroduction(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	idx := 0
	for text, want := range map[string]string{"自我介绍，我叫禤知远": "禤知远", "我的姓名是陈工": "陈工", "姓名更正为李明": "李明", "我叫林甲": "林甲", "本人为林某": "林某", "我叫牛排": "", "我叫马车": "", "我叫林师": "", "本人为工程师": ""} {
		idx++
		item := ""
		if want != "" {
			item = `{"identity":{"action":"introduce","name":"` + want + `"}}`
		}
		a := d.model(item, d.plan(fmt.Sprint("explicit", idx), text))
		if (a.Batch == nil) != (want == "") || a.Batch != nil && a.Batch.Items[0].Profile.Aliases[0].Text != want {
			t.Fatal(text, a)
		}
	}
}

// A retry receipt from an older version must not revive its interpretation.
func TestR4RetryOriginalIntent(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	p := d.plan("old", "我叫陈工")
	if ans := d.send(p); ans.Batch != nil {
		t.Fatal(ans)
	}
	input, e := chatInput(p.Request.Question, p.Parts, p.Context)
	must(t, e)
	_, e = d.s.db.Exec("UPDATE agent_chat_review SET outcome='retry' WHERE task='old'")
	must(t, e)
	_, e = d.s.db.Exec("INSERT INTO agent_chat_retry VALUES('old','[]',?)", sum([]byte(input)))
	must(t, e)
	q := p.Request
	q.Token = ""
	q.ReviewOf = "old"
	q.Task = "retry"
	p, e = d.PlanChat(q)
	must(t, e)
	if p.Request.Token == "" || !p.Request.ManualOnly {
		t.Fatal(p)
	}
	p.Request.Confirmed = true
	a, e := d.Chat(p.Request)
	must(t, e)
	if len(d.wire) != 1 || <-d.wire != input || a.Batch != nil || a.RetryReview {
		t.Fatal(a)
	}
	var n int
	must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
}
