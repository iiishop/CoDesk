package connector

import (
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func observationFixture(t *testing.T) (*Service, Execution) {
	t.Helper()
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := store.Open(ctx, ":memory:")
	check(err)
	t.Cleanup(func() { check(db.Close()) })
	w, err := workitem.New(ctx, db).Save(workitem.Draft{Title: "Item", Status: "todo", Priority: "none"})
	check(err)
	s := &Service{ctx: ctx, db: db, engine: events.New(db), meta: Metadata{ProviderID: "board", Capabilities: []string{EmitEvents}}}
	a := Execution{OperationID: "op", IssueID: "card", Request: Dispatch{Ref: w.Ref}, Target: Config{Workspace: "team"}}
	_, err = db.Exec(`INSERT INTO external_execution(item,operation_id,external_provider,phase,external_issue_id,request)
 VALUES(?,'op','board','linked','card','{}')`, w.Ref.ID)
	check(err)
	return s, a
}

func TestPersistCoarseClock(t *testing.T) {
	s, a := observationFixture(t)
	tick := time.Unix(1700000000, 0).UTC()
	now := tick
	save := func(status string) error {
		return s.persistWithClock(&a, Snapshot{Status: status}, func() time.Time { return now })
	}
	for i, status := range []string{"open", "running", "done"} {
		if err := save(status); err != nil {
			t.Fatalf("same tick %s: %v", status, err)
		}
		var observed, seq int64
		if err := s.db.QueryRow("SELECT observed,seq FROM event_cursor").Scan(&observed, &seq); err != nil {
			t.Fatal(err)
		}
		if seq != int64(i+1) || observed != tick.UnixNano()+int64(i) {
			t.Fatalf("step %d: seq=%d observed=%d", i, seq, observed)
		}
	}
	now = tick.Add(-time.Nanosecond)
	if err := save("stale"); err == nil || err.Error() != "revision_conflict" {
		t.Fatalf("backwards clock: %v", err)
	}
	var status string
	if err := s.db.QueryRow("SELECT json_extract(snapshot,'$.status') FROM external_execution").Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "done" {
		t.Fatalf("stale write committed: %s", status)
	}
	now = tick.Add(time.Second)
	if err := save("reopened"); err != nil {
		t.Fatal(err)
	}
}

func TestWindowAndDeliveryChanges(t *testing.T) {
	s, a := observationFixture(t)
	ctx := t.Context()
	db := s.db
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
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
	check(workspace.New(ctx, db).DeleteObject(a.Request.Ref))
	list, e := s.engine.Timeline(events.Filter{ProviderID: "board"})
	check(e)
	if list[0].Snapshot != "" {
		t.Fatal("deleted item's observation visible")
	}
}
