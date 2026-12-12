package events

import (
	"path/filepath"
	"testing"
	"time"
	_ "time/tzdata"

	"github.com/iiishop/CoDesk/internal/workitem"
)

func enable(t *testing.T, e *Engine) {
	s, err := e.Settings()
	check(t, err)
	s.Native = true
	check(t, e.Save(s))
}
func background() bool { return false }
func TestQuietRateAndFailure(t *testing.T) {
	e := open(t, ":memory:")
	enable(t, e)
	seed(t, e, 1)
	now := noon.Add(10 * time.Hour)
	e.now = func() time.Time { return now }
	calls := 0
	send := func(id string, n int) string {
		calls++
		if n != 1 || !e.CanOpen(id) {
			t.Fatal(id, n)
		}
		if calls == 2 {
			return "send_failed"
		}
		return ""
	}
	for _, h := range []int{0, 4, 9, 10} {
		now = noon.Add(time.Duration(10+h) * time.Hour)
		check(t, e.Scan())
		check(t, e.Dispatch(background, send))
		if (h < 10 && calls != 0) || (h == 10 && calls != 1) {
			t.Fatal(h, calls)
		}
	}
	for i, d := range []int{14, 15} {
		now = noon.Add(20*time.Hour + time.Duration(d)*time.Minute)
		execSQL(t, e, "INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES(?,1,'p','q','private',?,'agreed')", i+10, now.Add(time.Hour).Format(time.RFC3339))
		check(t, e.Scan())
		check(t, e.Dispatch(background, send))
		if calls != i+1 {
			t.Fatal(calls)
		}
	}
	s, err := e.Settings()
	check(t, err)
	if s.Native {
		t.Fatal("failed channel enabled")
	}
	box, err := e.Inbox()
	check(t, err)
	if box.Unread != 4 {
		t.Fatal(box)
	}
	list, err := e.Timeline(Filter{Outcome: "failed"})
	check(t, err)
	if len(list) != 1 {
		t.Fatal(list)
	}
}
func TestAttemptCrash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "e.db")
	e := open(t, path)
	enable(t, e)
	seed(t, e, 1)
	check(t, e.Scan())
	func() {
		defer func() {
			if recover() != "crash" {
				t.Fatal("no attempt")
			}
		}()
		check(t, e.Dispatch(background, func(string, int) string { panic("crash") }))
	}()
	check(t, e.db.Close())
	e = open(t, path)
	check(t, e.Recover())
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("repeated"); return "" }))
	box, err := e.Inbox()
	check(t, err)
	c, err := e.Trace(box.Items[0].EventID)
	check(t, err)
	if c.Deliveries[0].State != "unknown" {
		t.Fatal(c)
	}
}
func TestDailyAndDST(t *testing.T) {
	e := open(t, ":memory:")
	execSQL(t, e, "INSERT INTO exchange(id,revision,title,body,occurred_at,context) VALUES('x',1,'t','private','',''),('y',1,'t','private','','')")
	org, err := e.Organization("x")
	check(t, err)
	check(t, e.SetPending("x", org, true))
	zone, err := time.LoadLocation("America/New_York")
	check(t, err)
	for _, v := range []string{"2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "2026-11-02T14:00:00Z"} {
		at, err := time.Parse(time.RFC3339, v)
		check(t, err)
		e.now = func() time.Time { return at.In(zone) }
		check(t, e.Scan())
	}
	org, err = e.Organization("x")
	check(t, err)
	check(t, e.SetPending("x", org, false))
	e.now = func() time.Time { return noon }
	check(t, e.Scan())
	list, err := e.Timeline(Filter{Kind: "daily"})
	check(t, err)
	if len(list) != 2 || list[0].SubjectID != "x" {
		t.Fatal(list)
	}
}

func TestPreflight(t *testing.T) {
	for _, change := range []string{"rescheduled", "fulfilled", "deleted", "disabled", "foreground", "read"} {
		t.Run(change, func(t *testing.T) {
			e := open(t, ":memory:")
			enable(t, e)
			seed(t, e, 1)
			check(t, e.Scan())
			switch change {
			case "rescheduled":
				execSQL(t, e, "UPDATE commitment SET due_at=?,revision=revision+1", noon.Add(7*24*time.Hour).Format(time.RFC3339))
			case "fulfilled":
				execSQL(t, e, "UPDATE commitment SET status='fulfilled'")
			case "deleted":
				execSQL(t, e, "UPDATE commitment SET deleted=1")
			case "disabled":
				s, err := e.Settings()
				check(t, err)
				s.Due = false
				check(t, e.Save(s))
			case "read":
				b, err := e.Inbox()
				check(t, err)
				check(t, e.MarkRead(b.Items[0].ID))
			}
			check(t, e.Dispatch(func() bool { return change == "foreground" }, func(string, int) string { t.Fatal("sent stale"); return "" }))
			b, err := e.Inbox()
			check(t, err)
			c, err := e.Trace(b.Items[0].EventID)
			check(t, err)
			if c.Deliveries[0].State != "skipped" || c.Edges[len(c.Edges)-1].Explanation == "" {
				t.Fatal(c)
			}
		})
	}
}

func TestCooldownAndDedup(t *testing.T) {
	e := open(t, ":memory:")
	seed(t, e, 1)
	check(t, e.Scan())
	for i, d := range []int{16, 17, 18} {
		e.now = func() time.Time { return noon.Add(time.Duration(i*3) * time.Hour) }
		execSQL(t, e, "UPDATE commitment SET revision=revision+1,due_at=?", noon.Add(time.Duration(d)*time.Hour).Format(time.RFC3339))
		check(t, e.Scan())
	}
	list, err := e.Timeline(Filter{Outcome: "skipped"})
	check(t, err)
	if len(list) != 2 {
		t.Fatal(list)
	}
	for i, want := range []string{"cooldown", "duplicate"} {
		c, err := e.Trace(list[i].ID)
		check(t, err)
		if c.Edges[0].ReasonCode != want {
			t.Fatal(c)
		}
	}
	b, err := e.Inbox()
	check(t, err)
	if b.Unread != 2 {
		t.Fatal(b)
	}
}
func TestProviderIsolationAndRevocation(t *testing.T) {
	e := open(t, ":memory:")
	enable(t, e)
	s := Snapshot{ProviderID: "board", Account: "test", SourceType: "issue", ID: "X", State: "A", Observed: noon.Add(-time.Minute), Authorized: true}
	for _, p := range []string{"board", "calendar"} {
		s.ProviderID = p
		s.State = "A"
		s.Observed = noon.Add(-time.Minute)
		check(t, e.Accept(s))
		s.State = "B"
		s.Observed = noon
		check(t, e.Accept(s))
	}
	check(t, e.Scan())
	s.Authorized = false
	s.Observed = noon.Add(time.Second)
	check(t, e.Accept(s))
	calls := 0
	check(t, e.Dispatch(background, func(_ string, n int) string {
		calls++
		if n != 1 {
			t.Fatal(n)
		}
		return ""
	}))
	if calls != 1 {
		t.Fatal(calls)
	}
	list, err := e.Timeline(Filter{ProviderID: "calendar"})
	check(t, err)
	if len(list) != 1 || list[0].Snapshot != "" {
		t.Fatal("revoked snapshot exposed", list)
	}
}
func TestQuietDigest(t *testing.T) {
	e := open(t, ":memory:")
	enable(t, e)
	now := noon.Add(11 * time.Hour)
	e.now = func() time.Time { return now }
	for i := range 3 {
		execSQL(t, e, "INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES(?,1,'p','q','private',?,'agreed')", i, now.Add(12*time.Hour).Format(time.RFC3339))
		check(t, e.Scan())
		check(t, e.Dispatch(background, func(string, int) string { t.Fatal("disturbed"); return "" }))
		now = now.Add(time.Hour)
	}
	now = noon.Add(20 * time.Hour)
	calls := 0
	check(t, e.Dispatch(background, func(_ string, n int) string {
		calls++
		if n != 3 {
			t.Fatalf("digest count=%d", n)
		}
		return ""
	}))
	if calls != 1 {
		t.Fatal(calls)
	}
}

func TestLateInvalidation(t *testing.T) {
	e := open(t, ":memory:")
	enable(t, e)
	seed(t, e, 1)
	check(t, e.Scan())
	check(t, e.Dispatch(background, func(id string, count int) string {
		execSQL(t, e, "UPDATE commitment SET status='fulfilled'")
		if e.CanOpen(id) {
			t.Fatal("stale activation")
		}
		return "invalidated"
	}))
	s, err := e.Settings()
	check(t, err)
	if !s.Native {
		t.Fatal("object change disabled channel")
	}
}

func TestSpringForwardQuietEnd(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	check(t, err)
	before := time.Date(2026, time.March, 8, 1, 59, 0, 0, zone)
	after := before.Add(time.Minute)
	if after.Format("15:04") != "03:00" {
		t.Fatal("expected a skipped 02:00 hour", after)
	}
	e := open(t, ":memory:")
	now := before
	e.now = func() time.Time { return now }
	s, err := e.Settings()
	check(t, err)
	s.Native, s.QuietEnd = true, "02:30"
	check(t, e.Save(s))
	execSQL(t, e, "INSERT INTO exchange(id,revision,title,body,occurred_at,context,pending_revision) VALUES('x',1,'t','private','','',1)")
	var calls int
	for _, at := range []time.Time{before, after, after.Add(time.Minute)} {
		now = at
		check(t, e.Scan())
		check(t, e.Dispatch(background, func(_ string, n int) string {
			calls++
			if !now.Equal(after) || n != 1 {
				t.Fatalf("unexpected dispatch at %s, count %d", now, n)
			}
			return ""
		}))
		if now.Equal(after) && calls != 1 {
			t.Fatal("not dispatched at first valid minute")
		}
	}
	list, err := e.Timeline(Filter{Kind: "daily"})
	check(t, err)
	if calls != 1 || len(list) != 1 {
		t.Fatal(calls, list)
	}
	chain, err := e.Trace(list[0].ID)
	check(t, err)
	if len(chain.Deliveries) != 1 || chain.Deliveries[0].AttemptAt != after.Unix() || chain.Deliveries[0].State != "submitted" {
		t.Fatal(chain)
	}
}

func TestWorkAndExternalQuietDigest(t *testing.T) {
	e := open(t, ":memory:")
	enable(t, e)
	item, err := workitem.New(t.Context(), e.db).Save(workitem.Draft{Title: "Item", Status: "todo", Priority: "none"})
	check(t, err)
	now := noon.Add(11 * time.Hour)
	e.now = func() time.Time { return now }
	execSQL(t, e, "UPDATE schedule SET next_fire_at=? WHERE subject_type='work_item'", now.Unix())
	quietScan := func() {
		check(t, e.Scan())
		check(t, e.Dispatch(background, func(string, int) string { t.Fatal("unexpected quiet delivery"); return "" }))
	}
	quietScan()
	s := Snapshot{ProviderID: "board", Account: "team", ID: "card", SourceType: "execution", WorkItemID: item.Ref.ID, Authorized: true, State: "A", Observed: now}
	check(t, e.Accept(s))
	now = now.Add(time.Minute)
	s.State, s.Observed = "B", now
	check(t, e.Accept(s))
	quietScan()
	now = noon.Add(20 * time.Hour)
	calls := 0
	check(t, e.Dispatch(background, func(id string, n int) string {
		calls++
		if n != 2 {
			t.Fatal("expected two sources", n)
		}
		return ""
	}))
	list, err := e.WorkItemEvents(item.Ref.ID)
	check(t, err)
	if calls != 1 || len(list) != 2 {
		t.Fatal(calls, list)
	}
	for _, v := range list {
		c, err := e.Trace(v.ID)
		check(t, err)
		if len(c.Deliveries) == 0 || len(c.Items) != 1 || c.Event.WorkItemID != item.Ref.ID {
			t.Fatal(c)
		}
	}
}
