package workspace

import (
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
