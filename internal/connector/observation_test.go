package connector

import (
	"testing"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func TestWindowAndDeliveryChanges(t *testing.T) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := store.Open(ctx, ":memory:")
	check(err)
	defer func() { check(db.Close()) }()
	w, err := workitem.New(ctx, db).Save(workitem.Draft{Title: "Item", Status: "todo", Priority: "none"})
	check(err)
	s := &Service{ctx: ctx, db: db, engine: events.New(db), meta: Metadata{ProviderID: "board", Capabilities: []string{EmitEvents}}}
	a := Execution{OperationID: "op", IssueID: "card", Request: Dispatch{Ref: w.Ref}, Target: Config{Workspace: "team"}}
	_, err = db.Exec(`INSERT INTO external_execution(item,operation_id,external_provider,phase,external_issue_id,request)
 VALUES(?,'op','board','linked','card','{}')`, w.Ref.ID)
	check(err)
	x := Snapshot{Status: "open", Comments: []Comment{{ID: "c", Attachments: []Attachment{{ID: "first"}}}}}
	save := func(n int) {
		t.Helper()
		check(s.persist(&a, x))
		check(s.engine.Scan())
		list, e := s.engine.Timeline(events.Filter{ProviderID: "board"})
		check(e)
		if len(list) != n {
			t.Fatalf("want %d delivery changes, got %+v", n, list)
		}
	}
	save(0)
	comments := x.Comments
	x.Comments = nil
	save(0)
	x.Comments = comments
	save(0)
	x.Comments[0].Attachments = append(x.Comments[0].Attachments, Attachment{ID: "second"})
	save(1)
	x.PRs = []PR{{ID: "pr", State: "open"}}
	save(2)
	x.PRs[0].State = "closed"
	save(3)
	x.Runs = []Run{{ID: "r", Status: "running"}}
	save(4)
	x.Runs[0].Status = "completed"
	save(5)
	check(workspace.New(ctx, db).DeleteObject(w.Ref))
	list, e := s.engine.Timeline(events.Filter{ProviderID: "board"})
	check(e)
	if list[0].Snapshot != "" {
		t.Fatal("deleted item's observation visible")
	}
}
