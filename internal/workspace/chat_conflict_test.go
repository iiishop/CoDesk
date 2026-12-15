package workspace

import (
	"database/sql"
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

// DEA-812 lastwords, cancel8a and lastdone3. Model decisions here are fixtures,
// while task revisions, coverage, dispatch fences and restart use SQLite.
func TestFlowWithdrawalConflictRecovery(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	id := h.SessionID
	var f FlowState
	submit := func(text string) {
		f, e = a.SubmitChatInput(id, fmt.Sprint(f.Seq+1), f.Seq+1, text)
		must(t, e)
	}
	decide := func(changes ...FlowTask) {
		must(t, s.transaction(func(tx *sql.Tx) error { return applyDecision(tx, id, f.Seq, changes) }))
		f, e = a.ChatFlow(id)
		must(t, e)
	}
	submit("我是林禾，南湾试点试用了三台记录仪，报价860元。请给研发部起草一份走访纪要，只在本机预览，不要发。")
	submit("报价先只留给我，周四下午回访问续航。")
	submit("回访改到周五上午，顺便问问导出速度。")
	decide(FlowTask{Question: "南湾走访纪要", Audience: "selected", State: "ready", Note: "报价仅本人"})
	goal := f.Tasks[0]
	submit("另外帮我查一下工作事项「北岸样机归还」，要去仓库哪个区？这事和纪要无关。")
	decide(FlowTask{Question: "北岸样机归还要去哪个区", Audience: "private", State: "ready"})
	query := f.Tasks[1]
	submit("南湾这份纪要现在整份先只留给我，撤下部门预览。")
	submit("周五回访再问一下电池能不能换。")
	decide(FlowTask{State: "clarify", Audience: "private", Question: "同一任务有多项冲突的变更，请说明希望保留哪项修改。"})
	var path, name string
	var n int
	must(t, s.db.QueryRow("PRAGMA database_list").Scan(&n, &name, &path))
	must(t, s.db.Close())
	db, e := store.Open(t.Context(), path)
	must(t, e)
	defer db.Close()
	s = New(t.Context(), db)
	a, e = NewAgent(s, t.TempDir(), nil)
	must(t, e)
	f, e = a.ChatFlow(id)
	must(t, e)
	if len(f.Tasks) != 2 {
		t.Errorf("unbound clarification left stale card: %+v", f.Tasks)
	}
	for _, x := range f.Tasks {
		if x.State == "ready" && x.Audience == "selected" {
			t.Error("shared card reopened")
		}
	}
	q := ChatRequest{SessionID: id, FlowEpoch: f.Epoch, FlowTask: goal.ID, FlowRevision: goal.Revision, Question: goal.Question, Audience: []string{"member"}}
	must(t, s.transaction(func(tx *sql.Tx) error {
		first, e := heldFirst(tx, id, f.Seq+1)
		if e != nil || first != 5 {
			t.Fatal("missing unresolved batch", first, e)
		}
		if checkFlowTurn(tx, q) == nil {
			t.Error("old audience still authorized")
		}
		return checkFlowTurn(tx, ChatRequest{SessionID: id, FlowEpoch: f.Epoch, FlowTask: query.ID, FlowRevision: 1, Question: query.Question})
	}))
	// The cancellation must consume only the interrupted operation, even
	// when a clarification is pending and the read concerns the same item.
	_, e = db.Exec("INSERT INTO work_item VALUES('north',1,'北岸样机归还','仓库B区','',NULL,'todo','medium','','',0)")
	must(t, e)
	a.completeWork = func(*sql.Tx, Ref) error { t.Fatal("unexpected write"); return nil }
	ticket, e := a.PreviewChatWork(id, f.Epoch, Ref{Kind: "work_item", ID: "north", Revision: 1})
	must(t, e)
	_, e = a.PauseChat(id, "edit")
	must(t, e)
	submit("先别改了，取消把北岸样机归还标为完成，保持待开始。")
	ack := func() error {
		return s.transaction(func(tx *sql.Tx) error { return acknowledgeWorkStop(tx, id, f.Seq) })
	}
	must(t, s.transaction(func(tx *sql.Tx) error {
		first, e := heldFirst(tx, id, f.Seq)
		if first != f.Seq {
			t.Error("draft bundled into work cancellation")
		}
		return e
	}))
	must(t, ack())
	if ack() == nil {
		t.Fatal("consumed a stopped work ticket twice")
	}
	receipt, e := a.ConfirmChatWork(id, ticket.Ticket, true)
	must(t, e)
	if receipt.State != "stopped" {
		t.Fatal(receipt)
	}
	f, e = a.ChatFlow(id)
	must(t, e)
	if f.Paused || len(f.Receipts) != 1 || f.Tasks[1] != query || f.Tasks[0].State != "clarify" {
		t.Fatal(f)
	}
	submit("保留最新修改，整份南湾纪要仅我本人可见，不再给研发部。")
	if ack() == nil {
		t.Fatal("stale ticket consumed another input")
	}
	goal.Audience = "private"
	goal.Question = "本人纪要"
	decide(goal)
	if len(f.Tasks) != 2 || f.Tasks[1] != query {
		t.Errorf("stale conflict or lost query: %+v", f.Tasks)
	}
	q.FlowRevision++
	q.FlowEpoch = f.Epoch
	q.Question = goal.Question
	q.Audience = nil
	must(t, s.transaction(func(tx *sql.Tx) error {
		if e := checkFlowTurn(tx, q); e != nil {
			return e
		}
		in, _, e := scopeInputs(tx, q, nil)
		if e != nil {
			return e
		}
		var lines []string
		for _, v := range in.Utterances {
			lines = append(lines, v.Text)
		}
		text := strings.Join(lines, " ")
		for _, want := range []string{"三台记录仪", "周五上午", "续航", "导出速度", "电池能不能换", "撤下部门预览"} {
			if !strings.Contains(text, want) {
				t.Errorf("missing prior input %s", want)
			}
		}
		if strings.Contains(text, "北岸") || strings.Contains(text, "取消") {
			t.Error("unrelated query entered draft")
		}
		return nil
	}))
}

func TestFlowWithdrawalAndQuestionInOneBatch(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	id := h.SessionID
	send := func(seq int64, text string) { _, e := a.SubmitChatInput(id, fmt.Sprint(seq), seq, text); must(t, e) }
	send(1, "给研发部写南湾纪要，试用了三台记录仪，周五上午回访问续航和导出速度。")
	must(t, s.transaction(func(tx *sql.Tx) error {
		return applyDecision(tx, id, 1, []FlowTask{{Question: "南湾纪要", State: "ready", Audience: "selected"}})
	}))
	f, e := a.ChatFlow(id)
	must(t, e)
	task := f.Tasks[0]
	send(2, "南湾这份纪要现在整份先只留给我，撤下部门预览。")
	send(3, "周五回访再问一下电池能不能换。")
	task.Audience = "private"
	task.Question = "继续写本人稿"
	must(t, s.transaction(func(tx *sql.Tx) error { return applyDecision(tx, id, 3, []FlowTask{task}) }))
	f, e = a.ChatFlow(id)
	must(t, e)
	if len(f.Tasks) != 1 || f.Tasks[0].Audience != "private" || f.Tasks[0].Revision != 2 || f.Tasks[0].State != "ready" {
		t.Fatal(f)
	}
	q := ChatRequest{SessionID: id, FlowEpoch: f.Epoch, FlowTask: task.ID, FlowRevision: 2, Question: task.Question}
	must(t, s.transaction(func(tx *sql.Tx) error {
		if e := checkFlowTurn(tx, q); e != nil {
			return e
		}
		draft, e := isDraft(tx, q)
		if e != nil || !draft {
			t.Fatal("withdrawal lost draft limits", e)
		}
		in, _, e := scopeInputs(tx, q, nil)
		if e != nil {
			return e
		}
		if in.Purpose != "private" || len(in.Utterances) != 3 {
			t.Fatal(in)
		}
		for i, input := range f.Inputs {
			if in.Utterances[i].Text != input.Text {
				t.Fatal("missing original", i)
			}
		}
		q.Audience = []string{"old"}
		if checkFlowTurn(tx, q) == nil {
			t.Fatal("private revision shared")
		}
		return nil
	}))
}

// Older databases may still have an independent, unaddressed clarification.
// A direct call must not bypass the same hold as the restored frontend.
func TestFlowLegacyUnresolvedAudience(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	id := h.SessionID
	f, e := a.SubmitChatInput(id, "one", 1, "整理走访纪要，另有一项待核对。")
	must(t, e)
	must(t, s.transaction(func(tx *sql.Tx) error {
		return applyDecision(tx, id, 1, []FlowTask{
			{Question: "走访纪要", State: "ready", Audience: "selected"},
			{Question: "请核对范围", State: "clarify", Audience: "private"},
		})
	}))
	f, e = a.ChatFlow(id)
	must(t, e)
	task := f.Tasks[0]
	q := ChatRequest{SessionID: id, FlowEpoch: f.Epoch, FlowTask: task.ID, FlowRevision: task.Revision, Question: task.Question, Audience: []string{"old"}}
	must(t, s.transaction(func(tx *sql.Tx) error {
		if checkFlowTurn(tx, q) == nil {
			t.Error("unresolved legacy preview authorized")
		}
		return nil
	}))
}
