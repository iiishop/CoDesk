package workspace

import (
	"database/sql"
	"strings"
	"testing"
)

func TestDraftVisibleCoverage(t *testing.T) {
	facts := []string{"周三复测", "两台传感器"}
	for _, text := range []string{"两台传感器[周三复测]", "周三；两台传感器", "两台传感器\n[来源1]: 周三复测", "两台传感器 [引用](周三复测)"} {
		if len(missingFacts(text, facts)) != 1 {
			t.Fatal(text)
		}
	}
	if len(missingFacts("试用两台传感器，周三复测。", facts)) != 0 {
		t.Fatal("complete")
	}
}

func TestDraftCitedIntent(t *testing.T) {
	in := scopeInput{Purpose: "selected", Fragments: []scopeFragment{{ID: "1", Kind: "input", Text: "调出云亭试用记录"}, {ID: "2", Kind: "input", Text: "周三复测"}, {ID: "3", Kind: "source", Text: "试用了两台传感器"}}}
	goal := factQuote{"1", "云亭"}
	follow := factQuote{"2", "周三复测"}
	data := factQuote{"3", "两台传感器"}
	a := scopeAnswer{Facts: []factQuote{goal, follow}, Audience: "selected", Allow: []string{"3"}, Deny: []string{}}
	check := func(query string, facts []factQuote, valid bool) {
		t.Helper()
		plan, err := in.bindDraft(make([]flowFragmentKey, 3), a, []byte(query), facts)
		if (err == nil) != valid {
			t.Fatalf("query=%s facts=%v err=%v", query, facts, err)
		}
		if valid && (!strings.Contains(strings.Join(plan.quotes, " "), "周三复测") || plan.lookup == nil || plan.lookup.Query != "云亭" || plan.lookup.Purpose != "selected") {
			t.Fatal(plan)
		}
	}
	query := `{"id":"1","quote":"云亭"}`
	check(query, []factQuote{follow, data}, true)
	check("", []factQuote{follow}, false)
	check(query, nil, false)
	check(`{"id":"3","quote":"两台传感器"}`, []factQuote{follow, data}, false)
	check(query, []factQuote{{"2", "周四复测"}}, false)
	check(query, []factQuote{{"3", "三台传感器"}}, false)
	in.ManualOnly = true
	check(query, []factQuote{follow}, false)
	in.ManualOnly = false
	in.AfterLookup = true
	check(query, []factQuote{follow}, false)
}

func TestDraftLookupOutcomes(t *testing.T) {
	for _, test := range []struct {
		hits, verified int
		partial        bool
		state          string
	}{
		{0, 0, false, "empty"}, {1, 0, false, "unverified"}, {2, 1, true, "partial"}, {2, 1, false, "complete"},
	} {
		var p draftPlan
		if state := p.lookupResult(test.hits, test.verified, test.partial); state != test.state || (p.gap == "") != (state == "complete") {
			t.Fatal(test, state, p.gap)
		}
	}
}

func TestDraftPrivateRevision(t *testing.T) {
	d := identityTestDesk(t, false)
	q := d.plan("before", "私人纪要").Request
	q.Token = ""
	q.ManualOnly = true
	q.IncludeHistory = false
	task := FlowTask{Audience: "private", Question: q.Question, State: "ready", draft: true}
	edit := func(id, text string) ChatPlan {
		t.Helper()
		f, e := d.SubmitChatInput(d.session, id, task.Revision+1, text)
		must(t, e)
		must(t, d.s.transaction(func(tx *sql.Tx) error {
			if _, err := tx.Exec("UPDATE chat_flow SET channel=? WHERE session=?", q.Channel, d.session); err != nil {
				return err
			}
			return applyDecision(tx, d.session, f.Seq, []FlowTask{task})
		}))
		f, e = d.ChatFlow(d.session)
		must(t, e)
		task = f.Tasks[0]
		q.Task = id + "run"
		q.FlowTask = task.ID
		q.FlowRevision = task.Revision
		q.FlowEpoch = f.Epoch
		plan, e := d.PlanChat(q)
		must(t, e)
		plan.Request.Confirmed = true
		return plan
	}
	stale := edit("first", "起草私人纪要，周三复测")
	fresh := edit("second", "改到周四复测")
	if _, e := d.Chat(stale.Request); e == nil || len(d.wire) > 0 {
		t.Fatal("obsolete revision dispatched")
	}
	d.reply <- "已整理部分内容。"
	d.reply <- "仅列参考[周四复测]"
	answer, e := d.Chat(fresh.Request)
	must(t, e)
	if !answer.Truncated || !strings.Contains(answer.Text, "已整理部分内容。") || !strings.Contains(answer.ReviewNote, "周四复测") || len(d.wire) != 2 {
		t.Fatal(answer, len(d.wire))
	}
	for range 2 {
		raw := <-d.wire
		if strings.Contains(raw, "周三复测") || !strings.Contains(raw, "周四复测") {
			t.Fatal(raw)
		}
	}
	if tools := *d.lastTools.Load(); strings.Contains(tools, "codesk_lookup") || strings.Contains(tools, "codesk_stage") {
		t.Fatal(tools)
	}
}
