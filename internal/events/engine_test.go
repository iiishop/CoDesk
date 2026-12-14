package events

import (
	"context"
	"fmt"
	"go/build"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

var noon = time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func open(t *testing.T, path string) *Engine {
	db, err := store.Open(context.Background(), path)
	check(t, err)
	t.Cleanup(func() { check(t, db.Close()) })
	e := New(db)
	e.now = func() time.Time { return noon }
	execSQL(t, e, "INSERT OR IGNORE INTO entity(id,revision,kind,name) VALUES('p',1,'person','P'),('q',1,'person','Q')")
	return e
}
func execSQL(t *testing.T, e *Engine, q string, args ...any) {
	t.Helper()
	_, err := e.db.Exec(q, args...)
	check(t, err)
}
func seed(t *testing.T, e *Engine, n int) {
	for i := range n {
		execSQL(t, e, "INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES(?,1,'p','q','private',?,'agreed')", fmt.Sprint(i), noon.Add(16*time.Hour).Format(time.RFC3339))
	}
}
func TestRecovery(t *testing.T) {
	for _, n := range []int{50, 205} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "events.db")
			e := open(t, path)
			seed(t, e, n)
			page, err := e.claim(noon)
			check(t, err)
			if len(page) != min(n, 100) {
				t.Fatal(len(page))
			}
			check(t, e.db.Close())
			e = open(t, path)
			check(t, e.Scan())
			box, err := e.Inbox()
			check(t, err)
			if len(box.Items) != 0 {
				t.Fatal("unexpired lease")
			}
			e.now = func() time.Time { return noon.Add(time.Hour) }
			check(t, e.Scan())
			check(t, e.Scan())
			box, err = e.Inbox()
			check(t, err)
			if len(box.Items) != 1 || box.Items[0].Count != int64(n) || box.Unread != 1 {
				t.Fatal(box)
			}
			events, err := e.Timeline(Filter{TargetType: "summary", TargetID: box.Items[0].ID})
			check(t, err)
			if len(events) != n {
				t.Fatal(len(events))
			}
			check(t, e.MarkRead(box.Items[0].ID))
			chain, err := e.Trace(events[0].ID)
			check(t, err)
			if len(chain.Items) != 2 || chain.Items[0].ReadAt == 0 || len(chain.Deliveries) != 1 || len(chain.Edges) < 4 {
				t.Fatal(chain)
			}
			for _, f := range []Filter{{SubjectType: "commitment", SubjectID: events[0].SubjectID}, {TargetType: "delivery", TargetID: chain.Deliveries[0].ID}, {TargetType: "inbox", TargetID: chain.Items[0].ID}} {
				list, err := e.Timeline(f)
				check(t, err)
				if len(list) == 0 {
					t.Fatal(f)
				}
			}
		})
	}
}
func TestCommitmentFilter(t *testing.T) {
	e := open(t, ":memory:")
	seed(t, e, 6)
	execSQL(t, e, "UPDATE commitment SET revision=2,status=CASE id WHEN '0' THEN 'tentative' WHEN '1' THEN 'fulfilled' WHEN '2' THEN 'cancelled' ELSE status END,deleted=id='3',due_at=CASE WHEN id='4' THEN '' ELSE due_at END WHERE id<>'5'")
	check(t, e.Scan())
	list, err := e.Timeline(Filter{Outcome: "triggered"})
	check(t, err)
	if len(list) != 1 || list[0].SubjectID != "5" {
		t.Fatal(list)
	}
}
func TestReplay(t *testing.T) {
	e := open(t, ":memory:")
	for i, state := range []string{"A", "A", "B", "A", "C", "B"} {
		s := Snapshot{ProviderID: "calendar", Account: "a", SourceType: "meeting", ID: "1", State: state, Observed: noon.Add(time.Duration(i-6) * time.Second), Authorized: true}
		if i >= 4 {
			s.Upstream = "duplicate"
		}
		check(t, e.Accept(s))
	}
	check(t, e.Scan())
	list, err := e.Timeline(Filter{ProviderID: "calendar", SourceType: "meeting"})
	check(t, err)
	if len(list) != 3 || list[1].Snapshot != "A" || list[1].Title == "" {
		t.Fatal(list)
	}
}

func TestDailyOnePerDay(t *testing.T) {
	e := open(t, ":memory:")
	for _, id := range []string{"x", "y"} {
		execSQL(t, e, "INSERT INTO exchange(id,revision,title,body,occurred_at,context,pending_revision) VALUES(?,1,'private','private','','',1)", id)
		check(t, e.Scan())
	}
	b, err := e.Inbox()
	check(t, err)
	if len(b.Items) != 1 || b.Items[0].Count != 2 {
		t.Fatal(b)
	}
	for _, id := range []string{"x", "y"} {
		ev, err := e.Timeline(Filter{SubjectType: "exchange", SubjectID: id})
		check(t, err)
		if len(ev) != 1 {
			t.Fatal(ev)
		}
		c, err := e.Trace(ev[0].ID)
		check(t, err)
		if len(c.Items) != 2 || c.Items[1].ID != b.Items[0].ID {
			t.Fatal(c)
		}
	}
}
func TestSwitchTimeZone(t *testing.T) {
	e := open(t, ":memory:")
	execSQL(t, e, "INSERT INTO exchange(id,revision,title,body,occurred_at,context,pending_revision) VALUES('x',1,'t','private','','',1)")
	for _, offset := range []int{0, 13, 0, 13} {
		e.now = func() time.Time { return noon.In(time.FixedZone("local", offset*3600)) }
		check(t, e.Scan())
	}
	list, err := e.Timeline(Filter{Kind: "daily"})
	check(t, err)
	if len(list) != 2 {
		t.Fatal(list)
	}
}
func TestParallelClaimAndRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "e.db")
	e := open(t, path)
	seed(t, e, 50)
	errs := make(chan error, 2)
	for range 2 {
		go func() { errs <- e.Scan() }()
	}
	for range 2 {
		check(t, <-errs)
	}
	check(t, e.db.Close())
	e = open(t, path)
	check(t, e.Scan())
	b, err := e.Inbox()
	check(t, err)
	if b.Unread != 1 || b.Items[0].Count != 50 {
		t.Fatal(b)
	}
}

func TestWorkspaceWrites(t *testing.T) {
	e := open(t, ":memory:")
	local := workspace.New(t.Context(), e.db)
	workspace.OnReminderChange(local, e.Signal)
	for i, dir := range []bool{true, false} {
		p, q := "p", "q"
		if dir {
			p, q = q, p
		}
		d := workspace.CommitmentDraft{PromisorID: p, PromiseeID: q, Body: "private", Status: "agreed", DueAt: noon.Add(time.Duration(i*2-1) * time.Hour).Format(time.RFC3339Nano)}
		c, err := local.SaveCommitment(d)
		check(t, err)
		select {
		case <-e.Wake:
		default:
			t.Fatal("no change signal")
		}
		check(t, e.Scan())
		list, err := e.Timeline(Filter{SubjectID: c.Ref.ID, Outcome: "triggered"})
		check(t, err)
		if len(list) != 1 || list[0].Kind != []string{"overdue", "due"}[i] {
			t.Fatal(list)
		}
		d.Ref = c.Ref
		d.DueAt = noon.Add(48 * time.Hour).Format(time.RFC3339)
		c, err = local.SaveCommitment(d)
		check(t, err)
		check(t, local.DeleteObject(c.Ref))
	}
	e.now = func() time.Time { return noon.Add(72 * time.Hour) }
	check(t, e.Scan())
	box, err := e.Inbox()
	check(t, err)
	if box.Unread != 2 {
		t.Fatal(box)
	}
}
func TestDisabledAndValidation(t *testing.T) {
	e := open(t, ":memory:")
	s, err := e.Settings()
	check(t, err)
	if s.QuietStart != "22:00" || s.QuietEnd != "08:00" || s.Native || s.Resident {
		t.Fatal(s)
	}
	s.QuietEnd = "24:00"
	if e.Save(s) != invalid {
		t.Fatal("bad time")
	}
	s.QuietEnd = "08:00"
	s.Due = false
	check(t, e.Save(s))
	seed(t, e, 1)
	check(t, e.Scan())
	list, err := e.Timeline(Filter{Outcome: "skipped"})
	check(t, err)
	if len(list) != 1 {
		t.Fatal(list)
	}
	c, err := e.Trace(list[0].ID)
	check(t, err)
	if len(c.Items) != 0 || c.Edges[0].ReasonCode != "disabled" || c.Edges[0].RuleVersion != 2 {
		t.Fatal(c)
	}
}

// Exercise the real OS process boundary. No deferred rollback/Close runs on
// either child path. The parent reopens the same workspace after exit.
func TestProcessRecovery(t *testing.T) {
	if os.Getenv("CODESK_EVENT_CRASH_FIXTURE") == "1" && strings.HasSuffix(os.Args[len(os.Args)-1], "TestProcessRecovery$") {
		path := "workspace.sqlite"
		e := open(t, path)
		enable(t, e)
		seed(t, e, 50)
		check(t, e.Scan())
		check(t, e.Dispatch(background, func(_ string, n int) string {
			if n != 50 {
				t.Fatal(n)
			}
			os.Exit(42)
			return ""
		}))
		t.Fatal("no attempted delivery")
	}
	path := filepath.Join(t.TempDir(), "workspace.sqlite")
	cmd := exec.Command(os.Args[0], "-test.run=^TestProcessRecovery$")
	cmd.Dir = filepath.Dir(path)
	cmd.Env = append(os.Environ(), "CODESK_EVENT_CRASH_FIXTURE=1")
	out, err := cmd.CombinedOutput()
	if err == nil || cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 42 {
		t.Fatalf("expected interrupted dispatch: %v %s", err, out)
	}
	e := open(t, path)
	check(t, e.Recover())
	check(t, e.Scan())
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("replayed"); return "" }))
	b, err := e.Inbox()
	check(t, err)
	if len(b.Items) != 1 || b.Items[0].Count != 50 {
		t.Fatal(b)
	}
	list, err := e.Timeline(Filter{TargetType: "summary", TargetID: b.Items[0].ID})
	check(t, err)
	if len(list) != 50 {
		t.Fatal(len(list))
	}
	c, err := e.Trace(list[0].ID)
	check(t, err)
	if c.Deliveries[0].State != "unknown" {
		t.Fatal(c)
	}
}

func TestEngineHasNoModelOrTransportImports(t *testing.T) {
	p, err := build.Default.ImportDir(".", 0)
	check(t, err)
	for _, path := range p.Imports {
		if strings.HasPrefix(path, "net/") || path == "net" || path == "os/exec" || strings.HasPrefix(path, "github.com/iiishop/CoDesk/") && path != "github.com/iiishop/CoDesk/internal/store" {
			t.Fatal(path)
		}
	}
}

func TestEqualObservedAuthorization(t *testing.T) {
	for _, upstream := range []string{"", "seen", "new"} {
		t.Run("upstream="+upstream, func(t *testing.T) {
			e := open(t, ":memory:")
			s := Snapshot{ProviderID: "calendar", Account: "a", SourceType: "meeting", ID: "1", State: "A", Authorized: true, Observed: noon.Add(-2 * time.Second)}
			check(t, e.Accept(s))
			s.Upstream, s.State, s.Observed = "seen", "B", noon.Add(-time.Second)
			check(t, e.Accept(s))
			check(t, e.Accept(s))
			check(t, e.Scan())
			list, err := e.Timeline(Filter{})
			check(t, err)
			if len(list) != 1 || list[0].Snapshot != "B" {
				t.Fatal(list)
			}
			id := list[0].ID
			bad := s
			bad.State = "C"
			if err := e.Accept(bad); err != conflict {
				t.Errorf("same-time state conflict with seen ID: %v", err)
			}
			bad.Authorized = false
			if err := e.Accept(bad); err != conflict {
				t.Errorf("same-time revocation: %v", err)
			}
			s.Observed, s.Authorized, s.State = noon, false, ""
			check(t, e.Accept(s))
			check(t, e.Accept(s))
			s.Upstream, s.Authorized, s.State = upstream, true, "B"
			if err := e.Accept(s); err != conflict {
				t.Errorf("same-time reauthorization: %v", err)
			}
			list, err = e.Timeline(Filter{})
			check(t, err)
			chain, err := e.Trace(id)
			check(t, err)
			if len(list) != 1 || list[0].Snapshot != "" || chain.Event.Snapshot != "" {
				t.Fatalf("revoked data visible: %v, %q", list, chain.Event.Snapshot)
			}
		})
	}
}

func TestReauthorizeSeenUpstream(t *testing.T) {
	path := filepath.Join(t.TempDir(), "replay.db")
	e := open(t, path)
	s := Snapshot{ProviderID: "calendar", Account: "a", SourceType: "meeting", ID: "1", State: "A", Upstream: "a", Authorized: true, Observed: noon.Add(-8 * time.Hour)}
	check(t, e.Accept(s))
	s.State, s.Upstream, s.Observed = "B", "b", noon.Add(-7*time.Hour)
	check(t, e.Accept(s))
	e.now = func() time.Time { return noon.Add(-7 * time.Hour) }
	check(t, e.Scan())
	s.Authorized, s.State, s.Observed = false, "", noon.Add(-6*time.Hour)
	check(t, e.Accept(s))
	check(t, e.db.Close())
	e = open(t, path)
	s.Authorized, s.State, s.Observed = true, "B", noon.Add(-5*time.Hour)
	check(t, e.Accept(s))
	check(t, e.Accept(s))
	check(t, e.Scan())
	list, err := e.Timeline(Filter{})
	check(t, err)
	if len(list) != 1 || list[0].Snapshot != "B" {
		t.Errorf("expected restored baseline without backfill: %v", list)
	}
	check(t, e.db.Close())
	e = open(t, path)
	s.State, s.Upstream, s.Observed = "C", "c", noon
	check(t, e.Accept(s))
	check(t, e.Accept(s))
	check(t, e.Scan())
	list, err = e.Timeline(Filter{})
	check(t, err)
	if len(list) != 2 || list[0].Snapshot != "C" || list[0].Outcome != "triggered" || list[1].Snapshot != "B" {
		t.Fatalf("expected B then C: %v", list)
	}
	c, err := e.Trace(list[0].ID)
	check(t, err)
	if len(c.Items) != 1 || len(c.Deliveries) != 1 || c.Edges[0].RuleID != "change" {
		t.Fatal(c)
	}
}

func TestSeenStateAdvancesObservation(t *testing.T) {
	e := open(t, ":memory:")
	s := Snapshot{ProviderID: "calendar", Account: "a", SourceType: "meeting", ID: "1", State: "A", Upstream: "a", Authorized: true, Observed: noon.Add(-2 * time.Minute)}
	check(t, e.Accept(s))
	s.Observed = noon
	check(t, e.Accept(s))
	s.Authorized = false
	s.Observed = noon.Add(-time.Minute)
	if err := e.Accept(s); err != conflict {
		t.Fatalf("stale revocation accepted after newer observation: %v", err)
	}
	check(t, e.Scan())
	list, err := e.Timeline(Filter{})
	check(t, err)
	if len(list) != 0 {
		t.Fatalf("unchanged replay created events: %v", list)
	}
}

func TestSearchClosedActivity(t *testing.T) {
	dir := t.TempDir()
	e := open(t, filepath.Join(dir, "events.db"))
	seed(t, e, 2)
	check(t, e.Scan())
	a, err := workspace.NewAgent(workspace.New(t.Context(), e.db), dir, nil)
	check(t, err)
	box, err := e.Inbox()
	check(t, err)
	if len(box.Items) != 1 || box.Items[0].Count != 2 {
		t.Fatal(box)
	}
	q := workspace.ChatQuery{Query: "承诺 private", Kinds: []string{"event", "inbox"}}
	p, err := a.SearchChat(q)
	check(t, err)
	if len(p.Hits) != 3 || p.Incomplete {
		t.Fatal(p)
	}
	for _, hit := range p.Hits {
		v, err := a.OpenChatHit(hit.Ref, hit.Locator)
		check(t, err)
		if !strings.Contains(v.Body, "private") {
			t.Fatal(v)
		}
		if hit.Ref.Kind == "inbox" {
			if hit.Title != box.Items[0].Title || hit.State != "unread" {
				t.Fatal(hit)
			}
			check(t, e.MarkRead(box.Items[0].ID))
			if _, err := a.OpenChatHit(hit.Ref, hit.Locator); err == nil {
				t.Fatal("stale unread")
			}
		}
	}
	q.States = []string{"read"}
	p, err = a.SearchChat(q)
	check(t, err)
	if len(p.Hits) != 1 || p.Incomplete {
		t.Fatal(p)
	}
}
