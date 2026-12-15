package workspace

import (
	"database/sql"
	"fmt"
	"strings"
	"testing"
)

func TestFlowSequence(t *testing.T) {
	a, e := NewAgent(testWorkspace(t), t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	id := h.SessionID
	if _, e = a.SubmitChatInput(id, "b", 2, "周五"); e == nil {
		t.Fatal("gap")
	}
	for range 2 {
		f, e := a.SubmitChatInput(id, "a", 1, "报价仅本人")
		must(t, e)
		if len(f.Inputs) != 1 || f.Seq != 1 || f.Epoch != 1 || !f.Paused {
			t.Fatal(f)
		}
	}
	if _, e = a.SubmitChatInput(id, "a", 1, "改文"); e == nil {
		t.Fatal("replaced")
	}
	f, e := a.SubmitChatInput(id, "b", 2, "周五")
	must(t, e)
	if len(f.Inputs) != 2 || f.Inputs[0].Text != "报价仅本人" {
		t.Fatal(f)
	}
	next, e := a.SwitchChatSession(id, "")
	must(t, e)
	if _, e = a.ChatFlow(id); e == nil {
		t.Fatal("inactive")
	}
	f, e = a.ChatFlow(next)
	must(t, e)
	if len(f.Inputs) != 0 {
		t.Fatal(f)
	}
	_, e = a.SwitchChatSession(next, id)
	must(t, e)
	_, e = a.ClearChatHistory(id)
	must(t, e)
	var n int
	must(t, a.s.db.QueryRow("SELECT count(*) FROM chat_input").Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
}

func TestFlowDecisionPi(t *testing.T) {
	d := identityTestDesk(t, false)
	q := d.plan("run", "周五回访").Request
	f, e := d.SubmitChatInput(d.session, "a", 1, "报价仅本人，周五回访")
	must(t, e)
	d.reply <- `{\"changes\":[{\"id\":\"\",\"revision\":0,\"question\":\"周五回访\",\"state\":\"ready\",\"audience\":\"selected\",\"note\":\"报价仅本人\"}]}`
	f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
	must(t, e)
	if len(f.Tasks) != 1 || f.Paused || f.Tasks[0].Revision != 1 || !strings.Contains(<-d.wire, "报价仅本人") {
		t.Fatal(f)
	}
	q.Token = ""
	q.FlowTask = f.Tasks[0].ID
	q.FlowRevision = 1
	q.FlowEpoch = f.Epoch
	if _, e = d.PlanChat(q); e == nil {
		t.Fatal("audience downgrade")
	}
	q.AudienceTarget = personTarget(t, d)
	q.Audience = []string{d.person}
	q.IncludeHistory = false
	p, e := d.PlanChat(q)
	must(t, e)
	if len(p.Context)+len(p.Parts) != 0 {
		t.Fatal("context leak")
	}
	_, e = d.PauseChat(d.session, "ime")
	must(t, e)
	p.Request.Confirmed = true
	if _, e = d.Chat(p.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("late dispatch")
	}
}

func TestFlowPreexistingPreview(t *testing.T) {
	d := identityTestDesk(t, false)
	q := d.plan("old", "原来问题").Request
	_, e := d.PauseChat(d.session, "edit")
	must(t, e)
	q.Confirmed = true
	if _, e = d.Chat(q); e == nil || len(d.wire) > 0 {
		t.Fatal("pre-interruption preview dispatched")
	}
}

func TestFlowWithdrawalSurvivesEdit(t *testing.T) {
	for _, tc := range []struct{ state, audience string }{{"stopped", "selected"}, {"ready", "private"}} {
		t.Run(tc.state, func(t *testing.T) {
			a, e := NewAgent(testWorkspace(t), t.TempDir(), nil)
			must(t, e)
			h, e := a.GetChatHistory()
			must(t, e)
			id := h.SessionID
			decide := func(seq int64, task FlowTask) error {
				_, e := a.SubmitChatInput(id, fmt.Sprint(seq), seq, task.Question)
				must(t, e)
				return a.s.transaction(func(tx *sql.Tx) error { return applyDecision(tx, id, seq, []FlowTask{task}) })
			}
			must(t, decide(1, FlowTask{Question: "小组简报", State: "ready", Audience: "selected"}))
			f, e := a.ChatFlow(id)
			must(t, e)
			x := f.Tasks[0]
			x.Question = "整份撤回"
			x.State = tc.state
			x.Audience = tc.audience
			must(t, decide(2, x))
			x.Revision++
			x.State = "ready"
			x.Audience = "selected"
			x.Question = "再加上周五回访"
			if e := decide(3, x); e == nil {
				t.Fatal("ordinary follow-up reopened withdrawn audience")
			}
			f, e = a.ChatFlow(id)
			must(t, e)
			if !f.Paused || f.Seq != 3 || f.Tasks[0].Revision != 2 {
				t.Fatal(f)
			}
		})
	}
}

func TestFlowWithdrawnDraftTools(t *testing.T) {
	d := identityTestDesk(t, false)
	q := d.plan("render", "周三复测").Request
	for i, text := range []string{"给设计组整理测试简报", "整份改为我的私人草稿", "补上周三复测"} {
		seq := int64(i + 1)
		f, e := d.SubmitChatInput(d.session, fmt.Sprint(seq), seq, text)
		must(t, e)
		replies := []string{
			`{"id":"","revision":0,"question":"简报","state":"ready","audience":"selected","note":""}`,
			`{"id":"1","revision":1,"question":"本人草稿","state":"ready","audience":"private","note":""}`,
			`{"id":"1","revision":2,"question":"周三复测","state":"ready","audience":"private","note":""}`,
		}
		d.reply <- strings.ReplaceAll(`{"changes":[`+replies[i]+`]}`, `"`, `\"`)
		f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
		must(t, e)
		<-d.wire
		q.FlowTask = f.Tasks[0].ID
		q.FlowEpoch = f.Epoch
		q.FlowRevision = f.Tasks[0].Revision
	}
	q.Token = ""
	q.IncludeHistory = false
	for i, manual := range []bool{true, false} {
		q.Task = fmt.Sprint("render", i)
		q.ManualOnly = manual
		plan, e := d.PlanChat(q)
		must(t, e)
		plan.Request.Confirmed = true
		d.reply <- "周三复测"
		out, e := d.Chat(plan.Request)
		must(t, e)
		tools := *d.lastTools.Load()
		if out.Text != "周三复测" || out.Batch != nil || strings.Contains(tools, "codesk_stage") || strings.Contains(tools, "codesk_lookup") {
			t.Fatalf("withdrawn draft tools, manual=%t stage=%t lookup=%t", manual, strings.Contains(tools, "codesk_stage"), strings.Contains(tools, "codesk_lookup"))
		}
	}
}
