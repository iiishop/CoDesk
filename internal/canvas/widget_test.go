package canvas

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

const sample = `{"version":"widget.v1","theme":"v2-b","root":{"type":"Card","children":[{"type":"Text","text":"计划","token":"--cd-text"},{"type":"List","queryId":"openWork"},{"type":"ActionButton","queryId":"openWork","actionId":"complete"}]}}`

func setup(t *testing.T, s *Service) {
	d, err := os.ReadFile("../../DESIGN.md")
	must(t, err)
	s.design = string(d)
}
func TestRegistry(t *testing.T) {
	s := open(t, t.TempDir())
	setup(t, s)
	must(t, s.ValidateWidget(sample))
	for _, bad := range []string{`"style":"red",`, `"script":"run",`, `"html":"<b>",`, `"workspace":"x",`, `"rows":21,`, `"type":"Text",`} {
		if s.ValidateWidget(strings.Replace(sample, `"text":`, bad+`"text":`, 1)) == nil {
			t.Fatal(bad)
		}
	}
	for _, bad := range []string{"javascript:x", "https://x", "<script>", "${x}"} {
		if s.ValidateWidget(strings.Replace(sample, "计划", bad, 1)) == nil {
			t.Fatal(bad)
		}
	}
	for _, pair := range [][2]string{{"Card", "Iframe"}, {"--cd-text", "red"}, {"openWork", "select *"}, {"widget.v1", "widget.v2"}} {
		if s.ValidateWidget(strings.ReplaceAll(sample, pair[0], pair[1])) == nil {
			t.Fatal(pair)
		}
	}
	for _, nodes := range []string{strings.Repeat(`{"type":"Grid","children":[`, 9) + `{"type":"List","queryId":"openWork"}` + strings.Repeat("]}", 9), strings.Repeat(`{"type":"Text","text":"x"},`, 65) + `{"type":"List","queryId":"openWork"}`} {
		if s.ValidateWidget(sample[:strings.Index(sample, "[")+1]+nodes+"]}}") == nil {
			t.Fatal("budget")
		}
	}
}
func TestWidgetLifecycle(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	setup(t, s)
	apply(t, s, create("a"))
	w := workitem.New(t.Context(), s.db)
	item, err := w.Save(workitem.Draft{Title: "计划", Status: "todo", Priority: "none"})
	must(t, err)
	p := Placement{"place", "a", 1, "widget", Box{0, 0, 300, 200}, sample, 0, false}
	if _, err = s.PlaceWidget(p); err == nil {
		t.Fatal("implicit placement")
	}
	p.Confirmed = true
	for range 2 {
		v, err := s.PlaceWidget(p)
		must(t, err)
		if v != 2 {
			t.Fatal(v)
		}
	}
	p.OpID = "change"
	p.BaseRevision = 2
	p.Tree = strings.Replace(sample, "计划", "本周", 1)
	_, err = s.PlaceWidget(p)
	must(t, err)
	p.OpID = "rollback"
	p.BaseRevision = 3
	p.Tree = ""
	p.RestoreRev = 2
	_, err = s.PlaceWidget(p)
	must(t, err)
	must(t, s.db.Close())
	s = open(t, root)
	w = workitem.New(t.Context(), s.db)
	setup(t, s)
	history, err := s.WidgetHistory("a", "widget")
	must(t, err)
	if len(history) != 3 || history[0].Tree != sample {
		t.Fatal(history)
	}
	events := make(chan Snapshot, 8)
	Connect(s, s.design, func(v Snapshot) { events <- v })
	epoch, err := s.Activate("a")
	must(t, err)
	q := Subscription{"local", "a", epoch, "widget", 4, "openWork", "req"}
	bad := q
	bad.Workspace = "other"
	if _, err = s.Subscribe(bad); err == nil {
		t.Fatal("cross workspace")
	}
	snap, err := s.Subscribe(q)
	must(t, err)
	if len(snap.Rows) != 1 {
		t.Fatal(snap)
	}
	a := Action{snap.SubscriptionID, epoch, "complete", item.Ref, 1, "first", Params{"done"}}
	preview, err := s.ProposeAction(a)
	must(t, err)
	must(t, s.ConfirmAction(preview.Ticket, false))
	x, err := w.Get(item.Ref.ID)
	must(t, err)
	if x.Status != "todo" {
		t.Fatal(x)
	}
	a.RequestID = "second"
	preview, err = s.ProposeAction(a)
	must(t, err)
	for range 2 {
		must(t, s.ConfirmAction(preview.Ticket, true))
	}
	x, err = w.Get(item.Ref.ID)
	must(t, err)
	if x.Status != "done" || x.Ref.Revision != 2 {
		t.Fatal(x)
	}
	select {
	case v := <-events:
		if v.Seq != 2 || len(v.Rows) != 0 || v.Revoked {
			t.Fatal(v)
		}
	case <-time.After(time.Second):
		t.Fatal("missing push")
	}
	fresh, err := s.Snapshot(snap.SubscriptionID, epoch)
	must(t, err)
	if fresh.Seq != 2 || len(fresh.Rows) != 0 {
		t.Fatal(fresh)
	}
	_, err = s.Activate("")
	must(t, err)
	if _, err = s.Snapshot(snap.SubscriptionID, epoch); err == nil {
		t.Fatal("stale epoch")
	}
}
func TestIrisCatalog(t *testing.T) {
	s := open(t, t.TempDir())
	setup(t, s)
	raw := `{"version":"widget.v1","theme":"v2-b","root":{"type":"Stack","direction":"vertical","gap":"lg","align":"stretch","justify":"between","children":[{"type":"Grid","columns":3,"gap":"md","children":[{"type":"Card","surface":"solid","padding":"sm","children":[{"type":"Text","text":"本周","variant":"metric","tone":"muted","clamp":2},{"type":"Progress","label":"完成","queryId":"openWork","tone":"ok"},{"type":"Badge","tone":"review","text":"审核"},{"type":"List","queryId":"openWork","children":[{"type":"ActionButton","actionId":"complete","queryId":"openWork","variant":"ghost"}]},{"type":"EmptyState","text":"没有待办","description":"稍后再来查看"}]}]}]}}`
	must(t, s.ValidateWidget(raw))
	for _, pair := range [][2]string{{"ghost", "green"}, {"stretch", "left"}, {"review", "url"}, {"metric", "sm"}, {"columns\":3", "columns\":4"}, {"clamp\":2", "clamp\":0"}, {"solid", "glass"}} {
		if s.ValidateWidget(strings.Replace(raw, pair[0], pair[1], 1)) == nil {
			t.Fatal(pair)
		}
	}
}

func TestRevocationAndGaps(t *testing.T) {
	s := open(t, t.TempDir())
	setup(t, s)
	apply(t, s, create("a"))
	w := workitem.New(t.Context(), s.db)
	var x workitem.Item
	var err error
	for range 21 {
		x, err = w.Save(workitem.Draft{Title: "计划", Status: "todo", Priority: "none"})
		must(t, err)
	}
	p := Placement{"place", "a", 1, "widget", Box{0, 0, 300, 200}, sample, 0, true}
	_, err = s.PlaceWidget(p)
	must(t, err)
	epoch, err := s.Activate("a")
	must(t, err)
	q := Subscription{"local", "a", epoch, "widget", 2, "openWork", "req"}
	v, err := s.Subscribe(q)
	must(t, err)
	if len(v.Rows) != 20 {
		t.Fatal("row budget")
	}
	a := Action{v.SubscriptionID, epoch, "complete", x.Ref, x.Ref.Revision, "req1", Params{"done"}}
	d, err := s.ProposeAction(a)
	must(t, err)
	for i := 0; i < 2; i++ {
		x.Title += "新"
		x, err = w.Save(x.Draft)
		must(t, err)
		_, err = s.Snapshot(v.SubscriptionID, epoch)
		must(t, err)
	}
	if err = s.ConfirmAction(d.Ticket, true); err == nil {
		t.Fatal("stale action")
	}
	next, err := s.Snapshot(v.SubscriptionID, epoch)
	must(t, err)
	if next.Seq != v.Seq+2 || next.Rows[0].Ref != x.Ref {
		t.Fatal("gap recovery")
	}
	again, err := s.Snapshot(v.SubscriptionID, epoch)
	must(t, err)
	if again.Seq != next.Seq {
		t.Fatal("duplicate")
	}
	a.RequestID = "req2"
	a.TargetRef = x.Ref
	a.ExpectedRevision = x.Ref.Revision
	d, err = s.ProposeAction(a)
	must(t, err)
	s.Unsubscribe(v.SubscriptionID)
	if err = s.ConfirmAction(d.Ticket, true); err == nil {
		t.Fatal("unmounted")
	}
	q.RequestID = "req3"
	v, err = s.Subscribe(q)
	must(t, err)
	s.subscriptions[v.SubscriptionID].until = time.Time{}
	if _, err = s.Snapshot(v.SubscriptionID, epoch); err == nil {
		t.Fatal("expired lease")
	}
	q.RequestID = "req4"
	v, err = s.Subscribe(q)
	must(t, err)
	apply(t, s, edit("undo", 2, "undo"))
	if _, err = s.Snapshot(v.SubscriptionID, epoch); err == nil {
		t.Fatal("deleted widget")
	}
}

func TestLocalChanges(t *testing.T) {
	s := open(t, t.TempDir())
	setup(t, s)
	apply(t, s, create("a"))
	tree := `{"version":"widget.v1","theme":"v2-b","root":{"type":"Stack","children":[{"type":"List","queryId":"openCommitments"},{"type":"List","queryId":"dueCommitments"},{"type":"List","queryId":"people"},{"type":"List","queryId":"documents"}]}}`
	_, err := s.PlaceWidget(Placement{"place", "a", 1, "widget", unit, tree, 0, true})
	must(t, err)
	updates := make(chan Snapshot, 20)
	Connect(s, s.design, func(v Snapshot) { updates <- v })
	epoch, err := s.Activate("a")
	must(t, err)
	w := workspace.New(t.Context(), s.db)
	one, err := w.SaveEntity(workspace.EntityDraft{Name: "甲", Kind: "person"})
	must(t, err)
	two, err := w.SaveEntity(workspace.EntityDraft{Name: "乙", Kind: "person"})
	must(t, err)
	_, err = w.SaveDocument(workspace.DocumentDraft{Title: "计划", Markdown: "不向控件披露"})
	must(t, err)
	active := map[string]string{}
	for _, q := range []string{"people", "documents", "dueCommitments", "openCommitments"} {
		v, err := s.Subscribe(Subscription{"local", "a", epoch, "widget", 2, q, q})
		must(t, err)
		switch q {
		case "people":
			if len(v.Rows) != 2 {
				t.Fatal(v)
			}
		case "documents":
			if len(v.Rows) != 1 || v.Rows[0].Title != "计划" {
				t.Fatal(v)
			}
		default:
			active[v.SubscriptionID] = q
		}
	}
	c, err := w.SaveCommitment(workspace.CommitmentDraft{PromisorID: one.Ref.ID, PromiseeID: two.Ref.ID, Body: "提交", DueAt: "2020-01-01T00:00:00Z", Status: "agreed"})
	must(t, err)
	for i := 0; i < 2; i++ {
		seen := map[string]bool{}
		for range 2 {
			select {
			case v := <-updates:
				if active[v.SubscriptionID] == "" || seen[v.SubscriptionID] || len(v.Rows) != 1-i || v.Seq != int64(2+i) {
					t.Fatal(v)
				}
				seen[v.SubscriptionID] = true
			case <-time.After(time.Second):
				t.Fatal("missing local commit")
			}
		}
		if i == 0 {
			c.Status = "cancelled"
			_, err = w.SaveCommitment(c.CommitmentDraft)
			must(t, err)
		}
	}
	apply(t, s, edit("undo", 2, "undo"))
	for range 4 {
		select {
		case v := <-updates:
			payload, err := json.Marshal(v)
			must(t, err)
			var fields map[string]any
			must(t, json.Unmarshal(payload, &fields))
			if fields["canvasId"] != "a" || fields["elementId"] != "widget" || v.Epoch != epoch || v.SubscriptionID == "" || v.Seq < 2 {
				t.Fatal("incomplete revocation", v)
			}
			if !v.Revoked || len(v.Rows) > 0 {
				t.Fatal(v)
			}
		case <-time.After(time.Second):
			t.Fatal("no revocation")
		}
	}
}
func TestActionReceiptRollback(t *testing.T) {
	root := t.TempDir()
	s := open(t, root)
	setup(t, s)
	apply(t, s, create("a"))
	w := workitem.New(t.Context(), s.db)
	x, err := w.Save(workitem.Draft{Status: "todo", Title: "跟进", Priority: "low"})
	must(t, err)
	_, err = s.PlaceWidget(Placement{"place", "a", 1, "widget", unit, sample, 0, true})
	must(t, err)
	epoch, err := s.Activate("a")
	must(t, err)
	v, err := s.Subscribe(Subscription{"local", "a", epoch, "widget", 2, "openWork", "q"})
	must(t, err)
	action := Action{v.SubscriptionID, epoch, "complete", x.Ref, 1, "req", Params{"done"}}
	d, err := s.ProposeAction(action)
	must(t, err)
	_, err = s.db.Exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON canvas_action BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END")
	must(t, err)
	if err = s.ConfirmAction(d.Ticket, true); err == nil {
		t.Fatal("receipt error lost")
	}
	unchanged, err := w.Get(x.Ref.ID)
	must(t, err)
	if unchanged.Ref != x.Ref || unchanged.Status != "todo" {
		t.Fatal("partial write")
	}
	_, err = s.db.Exec("DROP TRIGGER refuse")
	must(t, err)
	must(t, s.ConfirmAction(d.Ticket, true))
	must(t, s.db.Close())
	s = open(t, root)
	must(t, s.ConfirmAction(d.Ticket, true))
	done, err := workitem.New(t.Context(), s.db).Get(x.Ref.ID)
	must(t, err)
	if done.Ref.Revision != 2 || done.Status != "done" {
		t.Fatal("repeated write")
	}
}

func TestRowDelta(t *testing.T) {
	s := open(t, t.TempDir())
	setup(t, s)
	apply(t, s, create("a"))
	w := workitem.New(t.Context(), s.db)
	d := workitem.Draft{Status: "todo", Title: "事项", Priority: "low"}
	x, err := w.Save(d)
	must(t, err)
	y, err := w.Save(d)
	must(t, err)
	_, err = s.PlaceWidget(Placement{"place", "a", 1, "widget", unit, sample, 0, true})
	must(t, err)
	ch := make(chan Snapshot, 4)
	Connect(s, s.design, func(v Snapshot) { ch <- v })
	epoch, err := s.Activate("a")
	must(t, err)
	v, err := s.Subscribe(Subscription{"local", "a", epoch, "widget", 2, "openWork", "q"})
	must(t, err)
	x.Title = "更改"
	x, err = w.Save(x.Draft)
	must(t, err)
	select {
	case change := <-ch:
		if len(change.Order) != 2 || change.Order[0] != x.Ref.ID || change.Order[1] != y.Ref.ID || len(change.Rows) != 1 || change.Rows[0].Ref != x.Ref {
			t.Fatal("unchanged row transmitted", change)
		}
	case <-time.After(time.Second):
		t.Fatal("no delta")
	}
	full, err := s.Snapshot(v.SubscriptionID, epoch)
	must(t, err)
	if len(full.Rows) != 2 || full.Rows[1].Ref != y.Ref {
		t.Fatal("snapshot missing row")
	}
}
