package events

import (
	"database/sql"
	"github.com/iiishop/CoDesk/internal/workspace"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func assignmentEngine(t *testing.T, path string) *Engine {
	e := open(t, path)
	e.AuthorizeReminder = workspace.ReminderAccess(e.db)
	execSQL(t, e, `INSERT INTO work_item VALUES('w',4,'SECRET','','',NULL,'todo','none','','',0);
 INSERT INTO conversation_message VALUES('m','m',0,'SECRET','');
 INSERT INTO proposal_batch VALUES('b','task','assignment',2,'applied','digest',NULL);
 INSERT INTO proposal_item VALUES('b','x',0,'{"assignment":{"kind":"work","due":"2026-12-11","roles":[{"role":"owner","name":"我"}],"waits":[{"status":"waiting","body":"SECRET","expected":"2026-12-09"}]}}','applied');
 INSERT INTO assignment_source VALUES('m','s','m','task','UTC','assignment','b');
 INSERT INTO assignment_line(batch,row_id,work) VALUES('b','x','w');
 INSERT INTO object_version SELECT 'work_item','w',1,'b','x','desktop',1,data,'hash' FROM assignment_live`)
	return e
}
func configure(t *testing.T, e *Engine, brief bool) ReminderRules {
	r, err := e.ReminderRules()
	check(t, err)
	if r.Enabled || r.Version != 1 || r.Time != "09:30" || len(r.Conditions) != 5 {
		t.Fatal(r)
	}
	r.Enabled = true
	r.Brief = brief
	out, err := e.SaveReminderRules(r)
	check(t, err)
	if _, err = e.SaveReminderRules(r); err != conflict {
		t.Fatal("stale update", err)
	}
	return out
}

func TestAssignmentFences(t *testing.T) {
	for _, phase := range []string{"claimed", "quiet", "attempted"} {
		for _, tc := range []struct {
			name, sql string
			want      int
		}{
			{"unchanged", "SELECT 1", 2},
			{"move", `UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.due','2027-01-01')`, 1},
			{"reply", `UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.waits[0].status','replied')`, 1},
			{"replace", `UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.waits[0].body','new')`, 1},
			{"partial", `UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.waits[0].status','partial','$.waits[#]',json('{"status":"waiting","expected":"2026-12-12"}'))`, 1},
			{"done", "UPDATE work_item SET status='done'", 0},
			{"cancel", "UPDATE work_item SET status='cancelled'", 0},
			{"delete", "UPDATE work_item SET deleted=1", 0},
			{"revoke", "INSERT INTO access_policy(version,policy,actor) VALUES(2,'{}','owner')", 0},
			{"membership", "UPDATE access_epoch SET value=value+1", 0},
		} {
			t.Run(phase+"/"+tc.name, func(t *testing.T) {
				e := assignmentEngine(t, ":memory:")
				configure(t, e, false)
				enable(t, e)
				mutate := func() { execSQL(t, e, tc.sql); execSQL(t, e, "UPDATE work_item SET revision=revision+1") }
				if phase == "claimed" {
					page, err := e.claim(noon)
					check(t, err)
					if len(page) != 2 {
						t.Fatal(page)
					}
					mutate()
					check(t, e.write(func(tx *sql.Tx) error {
						return e.evaluatePage(tx, page, noon)
					}))
					check(t, e.finish(noon))
				} else {
					check(t, e.Scan())
					if phase == "quiet" {
						execSQL(t, e, "UPDATE event_settings SET quiet_start='11:00',quiet_end='13:00'")
						check(t, e.Dispatch(background, func(string, int) string { t.Fatal("quiet"); return "" }))
						mutate()
						e.now = func() time.Time { return noon.Add(time.Hour) }
					}
				}
				calls := 0
				check(t, e.Dispatch(background, func(id string, n int) string {
					if phase == "attempted" {
						mutate()
					}
					valid, err := e.Recheck(id)
					check(t, err)
					if valid != tc.want || e.CanOpen(id) != (valid > 0) {
						t.Fatal("eligible", n, valid, tc.want)
					}
					if valid == 0 {
						return "invalidated"
					}
					calls++
					return ""
				}))
				if (calls != 0) != (tc.want > 0) || calls > 1 {
					t.Fatal("submissions", calls)
				}
				if tc.want == 0 && phase != "attempted" {
					var attempts int
					check(t, e.db.QueryRow("SELECT count(*) FROM delivery WHERE attempt_at>0").Scan(&attempts))
					if attempts != 0 {
						t.Fatal("stale attempt")
					}
				}
			})
		}
	}
}
func TestAssignmentWindows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "reminders.db")
	e := assignmentEngine(t, path)
	r := configure(t, e, true)
	now := noon.Add(-4 * time.Hour)
	e.now = func() time.Time { return now }
	assert := func(count int) {
		t.Helper()
		check(t, e.Scan())
		check(t, e.Scan())
		var got int
		check(t, e.db.QueryRow("SELECT count(*) FROM inbox WHERE event_id IS NOT NULL").Scan(&got))
		if got != count {
			t.Fatal(now, got, count)
		}
	}
	assert(0)
	now = now.Add(30 * time.Minute)
	assert(1)
	b, err := e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 2 || len(b.Brief) != 2 || b.BriefDay != b.Day || b.Brief[0].EventID == "" {
		t.Fatal(b)
	}
	now = now.Add(time.Hour)
	assert(3)
	check(t, e.db.Close())
	e = open(t, path)
	e.AuthorizeReminder = workspace.ReminderAccess(e.db)
	e.now = func() time.Time { return now }
	assert(3)
	now = now.AddDate(0, 0, 1)
	assert(4)
	now = now.AddDate(0, 0, 10)
	assert(5)
	r.Repeat = "daily"
	r.Brief = false
	r, err = e.SaveReminderRules(r)
	check(t, err)
	assert(6)
	now = now.AddDate(0, 0, 1)
	assert(7)
	r.Enabled = false
	_, err = e.SaveReminderRules(r)
	check(t, err)
	now = now.AddDate(0, 0, 1)
	assert(7)
	b, err = e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 1 || b.Items[0].WaitIndex != 0 || b.Items[0].Evidence != "m" {
		t.Fatal(b)
	}
}

func TestIdenticalWaitReplacement(t *testing.T) {
	for _, phase := range []string{"claimed", "quiet"} {
		t.Run(phase, func(t *testing.T) {
			e := assignmentEngine(t, ":memory:")
			execSQL(t, e, `UPDATE object_version SET snapshot='{"kind":"work"}';UPDATE assignment_line SET current_data='{"id":"x","kind":"work","title":"SECRET","due":"2026-12-11"}'`)
			configure(t, e, false)
			enable(t, e)
			s := workspace.New(t.Context(), e.db)
			review := func(b workspace.Batch, action string) workspace.Batch {
				result, err := s.ReviewBatch(workspace.Review{Operation: b.ID + action, ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: action})
				check(t, err)
				return result
			}
			add := func(op string) workspace.Batch {
				list, err := s.QueryAssignments("", "2026-12-10")
				check(t, err)
				b, err := s.ProposeChange(op, workspace.AssignmentChange{Target: &list[0].Work, Kind: "wait", Recipient: "王工", Value: "资料", Expected: "2026-12-09"}, "等王工资料")
				check(t, err)
				return review(b, "apply")
			}
			original := add("original")
			var page []slot
			var err error
			if phase == "claimed" {
				page, err = e.claim(noon)
				check(t, err)
				if len(page) != 2 {
					t.Fatal(page)
				}
			} else {
				execSQL(t, e, "UPDATE event_settings SET quiet_start='11:00',quiet_end='13:00'")
				check(t, e.Scan())
				check(t, e.Dispatch(background, func(string, int) string { t.Fatal("quiet"); return "" }))
			}
			review(original, "revert")
			replacement := add("replacement")
			if phase == "claimed" {
				check(t, e.write(func(tx *sql.Tx) error { return e.evaluatePage(tx, page, noon) }))
				check(t, e.finish(noon))
			}
			e.now = func() time.Time { return noon.Add(time.Hour) }
			calls := 0
			check(t, e.Dispatch(background, func(_ string, n int) string {
				if n != 1 {
					t.Fatalf("expected only Friday deadline, got %d", n)
				}
				calls++
				return ""
			}))
			if calls != 1 {
				t.Fatal("lost Friday")
			}
			check(t, e.Scan())
			board, err := e.ReminderBoard()
			check(t, err)
			if len(board.Items) != 2 || board.Items[1].Evidence != replacement.Task || board.Items[1].EventID == "" {
				t.Fatal(board)
			}
		})
	}
}

func TestConditionsAndRules(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	execSQL(t, e, `INSERT INTO work_item VALUES('blocker',1,'SECRET','','',NULL,'todo','none','','',0);
 INSERT INTO blocked_by VALUES('w','blocker');
 UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.roles[#]',json('{"role":"reporter","name":"市场部"}'));
 INSERT INTO assignment_event VALUES('w',4,'b','','{"kind":"decision"}',0)`)
	r := configure(t, e, false)
	assert := func(n int) {
		t.Helper()
		b, err := e.ReminderBoard()
		check(t, err)
		if len(b.Items) != n {
			t.Fatal(b)
		}
		for _, i := range b.Items {
			if i.Reason == "" || i.Next == "" || i.Evidence == "" {
				t.Fatal(i)
			}
		}
	}
	assert(5)
	for _, change := range []func(*ReminderRules){
		func(r *ReminderRules) { r.Time = "24:00" }, func(r *ReminderRules) { r.BriefTime = "8:30" },
		func(r *ReminderRules) { r.Scope = "work:unknown" }, func(r *ReminderRules) { r.LeadDays = 31 },
		func(r *ReminderRules) { r.LeadDays = -1 }, func(r *ReminderRules) { r.Repeat = "hourly" },
		func(r *ReminderRules) { r.Conditions = []string{"near", "near"} }, func(r *ReminderRules) { r.Conditions = []string{"unknown"} },
	} {
		bad := r
		change(&bad)
		if _, err := e.SaveReminderRules(bad); err != invalid {
			t.Fatal(bad, err)
		}
	}
	save := func() { t.Helper(); var err error; r, err = e.SaveReminderRules(r); check(t, err) }
	r.Scope = "assigned"
	save()
	assert(0)
	r.Scope = "mine"
	r.LeadDays = 0
	save()
	assert(4)
	r.Scope = "work:w"
	r.Conditions = []string{"blocked", "report", "decision"}
	save()
	assert(3)
	execSQL(t, e, "UPDATE work_item SET status='done' WHERE id='blocker'")
	assert(2)
	execSQL(t, e, "UPDATE assignment_event SET delta='{\"kind\":\"reported\"}'")
	assert(0)
	r.Conditions = []string{"waiting"}
	r.Repeat = "weekly"
	save()
	check(t, e.Scan())
	enable(t, e)
	r.Time = "14:00"
	save()
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("superseded rule"); return "" }))
	check(t, e.Scan())
	for _, d := range []struct{ hours, n int }{{1, 1}, {2, 2}, {26, 2}, {24*4 + 2, 3}, {24*4 + 2, 3}} {
		e.now = func() time.Time { return noon.Add(time.Duration(d.hours) * time.Hour) }
		check(t, e.Scan())
		list, err := e.Timeline(Filter{Kind: "reminder"})
		check(t, err)
		if len(list) != d.n {
			t.Fatal(d, list)
		}
	}
}

func TestBriefRevocation(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	configure(t, e, true)
	enable(t, e)
	check(t, e.Scan())
	b, err := e.ReminderBoard()
	check(t, err)
	if len(b.Brief) != 2 || len(b.Items) != 2 {
		t.Fatal(b)
	}
	for _, i := range append(b.Brief, b.Items...) {
		c, err := e.Trace(i.EventID)
		check(t, err)
		if len(c.Deliveries) != 1 || len(c.Items) == 0 || len(c.Edges) == 0 || c.Event.Snapshot == "SECRET" {
			t.Fatal(c)
		}
	}
	execSQL(t, e, "INSERT INTO access_policy(version,policy,actor) VALUES(2,'{}','owner')")
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("revoked"); return "" }))
	b, err = e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 2 || len(b.Brief) != 0 || b.Items[0].EventID != "" {
		t.Fatal("stale brief after policy change", b)
	}
}

func TestQuietAcrossMidnight(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	r := configure(t, e, false)
	enable(t, e)
	r.Repeat = "daily"
	r.Time = "23:00"
	_, err := e.SaveReminderRules(r)
	check(t, err)
	e.now = func() time.Time { return noon.Add(11 * time.Hour) }
	check(t, e.Scan())
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("quiet"); return "" }))
	e.now = func() time.Time { return noon.Add(20 * time.Hour) }
	check(t, e.Scan())
	calls := 0
	check(t, e.Dispatch(background, func(_ string, count int) string {
		calls++
		if count != 2 {
			t.Fatal(count)
		}
		return ""
	}))
	if calls != 1 {
		t.Fatal("lost digest", calls)
	}
}

func TestBriefReferencesAndLocalFallback(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	configure(t, e, true)
	check(t, e.Scan())
	check(t, e.Dispatch(background, func(string, int) string { t.Fatal("native disabled"); return "" }))
	var ok bool
	check(t, e.db.QueryRow(`SELECT count(*)=2 AND min(CASE WHEN type='object' THEN value->>'$.workId'='w' AND value->>'$.revision'=4 AND value->>'$.evidence'='m' ELSE 0 END) AND instr(refs,'SECRET')=0
 FROM personal_brief,json_each(refs)`).Scan(&ok))
	if !ok {
		t.Fatal("missing private evidence")
	}
	box, err := e.Inbox()
	check(t, err)
	if box.Unread != 1 {
		t.Fatal(box)
	}
	check(t, e.MarkRead(box.Items[0].ID))
	b, err := e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 2 || len(b.Brief) != 2 {
		t.Fatal(b)
	}
	for _, i := range append(b.Items, b.Brief...) {
		c, err := e.Trace(i.EventID)
		check(t, err)
		if c.Items[0].ReadAt == 0 || c.Deliveries[0].ErrorCode != "native_off" {
			t.Fatal(c)
		}
	}
}

func TestReminderConditionIdentity(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	execSQL(t, e, `INSERT INTO work_item VALUES('a',1,'A','','',NULL,'todo','none','','',0),('b',1,'B','','',NULL,'todo','none','','',0);
 INSERT INTO blocked_by VALUES('w','a'),('w','b');
 UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.roles',json('[{"role":"reporter","name":"甲"},{"role":"reporter","name":"乙"}]'))`)
	r := configure(t, e, false)
	r.Conditions = []string{"blocked", "report"}
	_, err := e.SaveReminderRules(r)
	check(t, err)
	check(t, e.Scan())
	b, err := e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 2 || b.Items[0].Condition != "blocked" || b.Items[1].Condition != "report" {
		t.Fatal("duplicate work condition", b)
	}
	for _, item := range b.Items {
		if item.EventID == "" {
			t.Fatal("missing receipt")
		}
	}
	execSQL(t, e, "UPDATE work_item SET status='done' WHERE id='a'")
	b, err = e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 2 || b.Items[0].EventID == "" {
		t.Fatal("still blocked", b)
	}
	execSQL(t, e, "UPDATE work_item SET status='done' WHERE id='b'")
	b, err = e.ReminderBoard()
	check(t, err)
	if len(b.Items) != 1 || b.Items[0].Condition != "report" {
		t.Fatal("unblocked", b)
	}
}

// A lease survives process loss, but its inputs can change before evaluation.
// Only a committed brief consumes the day, even if an earlier attempt was skipped.
func TestBriefLeaseRecovery(t *testing.T) {
	for _, mode := range []string{"unchanged", "move", "revokeDue", "revokeAll", "cancel", "restore", "policy", "disable"} {
		t.Run(mode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "brief.db")
			e := assignmentEngine(t, path)
			execSQL(t, e, `UPDATE assignment_line SET current_data=json_set((SELECT data FROM assignment_live),'$.id','x','$.title','SECRET')`)
			r := configure(t, e, true)
			enable(t, e)
			start := noon.Add(-3 * time.Hour)
			now := start
			page, err := e.claim(now)
			check(t, err)
			if len(page) != 1 || page[0].Rule != "brief" {
				t.Fatal(page)
			}
			allow := true
			restart := func() {
				check(t, e.db.Close())
				e = open(t, path)
				e.now = func() time.Time { return now }
				gate := workspace.ReminderAccess(e.db)
				e.AuthorizeReminder = func(tx *sql.Tx, id string, rev int64, kind, part string) (string, error) {
					if !allow && (mode == "revokeAll" || mode == "restore" || kind == "work_due") {
						return "", unavailable
					}
					return gate(tx, id, rev, kind, part)
				}
				check(t, e.Recover())
			}
			restart()
			want := 2
			switch mode {
			case "move":
				s := workspace.New(t.Context(), e.db)
				list, err := s.QueryAssignments("", now.Format(time.DateOnly))
				check(t, err)
				b, err := s.ProposeChange("move", workspace.AssignmentChange{Target: &list[0].Work, Kind: "due", Value: "2027-01-01"}, "改期至元旦")
				check(t, err)
				_, err = s.ReviewBatch(workspace.Review{Operation: "apply", ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: "apply"})
				check(t, err)
				want = 1
			case "revokeDue":
				allow = false
				want = 1
			case "revokeAll", "restore":
				allow = false
				want = 0
			case "cancel":
				execSQL(t, e, "UPDATE work_item SET status='cancelled',revision=revision+1")
				want = 0
			case "policy":
				execSQL(t, e, "INSERT INTO access_policy(version,policy,actor) VALUES(2,'{}','owner')")
			case "disable":
				r.Brief = false
				_, err = e.SaveReminderRules(r)
				check(t, err)
			}
			check(t, e.Scan())
			var count int
			check(t, e.db.QueryRow("SELECT count(*) FROM personal_brief").Scan(&count))
			if count != 0 {
				t.Fatal("bypassed live lease")
			}
			var calls int
			for _, elapsed := range []time.Duration{3 * time.Minute, 4 * time.Minute, 3 * time.Hour, 6 * time.Hour} {
				now = start.Add(elapsed)
				if elapsed == 4*time.Minute {
					restart()
					if mode == "restore" {
						allow = true
						want = 2
					}
				}
				check(t, e.Scan())
				b, err := e.ReminderBoard()
				check(t, err)
				if len(b.Items) != want || want > 0 && b.Items[want-1].Condition != "waiting" {
					t.Fatal(b)
				}
				expect := want
				if mode == "disable" {
					expect = 0
				}
				var records, receipts, old int
				check(t, e.db.QueryRow(`SELECT (SELECT count(*) FROM personal_brief),
 (SELECT count(*) FROM inbox i JOIN local_event v ON v.id=i.event_id WHERE v.kind='brief'),
 (SELECT count(*) FROM inbox i JOIN local_event v ON v.id=i.event_id WHERE v.source_key=?)`, page[0].Key).Scan(&records, &receipts, &old))
				if len(b.Brief) != expect || records != receipts || records > 1 || (records == 1) != (expect > 0) || expect > 0 && b.Brief[expect-1].Condition != "waiting" {
					t.Fatalf("%s active=%d records=%d receipts=%d brief=%d", now, len(b.Items), records, receipts, len(b.Brief))
				}
				if mode != "unchanged" && old != 0 {
					t.Fatal("stale snapshot reached inbox")
				}
				check(t, e.Dispatch(background, func(id string, n int) string {
					valid, err := e.Recheck(id)
					check(t, err)
					if n != valid || valid == 0 {
						t.Fatal("invalid submission", n, valid)
					}
					if now.Before(noon) {
						calls++
						if valid != 1 {
							t.Fatal("duplicate brief")
						}
					}
					return ""
				}))
				if calls != records {
					t.Fatal("brief submissions", calls, records)
				}
			}
		})
	}
}

// A crash after skipping the old claim leaves its batch open. A failure
// writing the replacement must not leave a partial event or consume the day.
func TestBriefReplacementRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "recovery.db")
	e := assignmentEngine(t, path)
	configure(t, e, true)
	now := noon.Add(-3 * time.Hour)
	page, err := e.claim(now)
	check(t, err)
	if len(page) != 1 || page[0].Rule != "brief" {
		t.Fatal(page)
	}
	execSQL(t, e, "UPDATE access_epoch SET value=value+1")
	check(t, e.write(func(tx *sql.Tx) error { return e.evaluatePage(tx, page, now) }))
	reopen := func() {
		check(t, e.db.Close())
		e = open(t, path)
		e.now = func() time.Time { return now }
		e.AuthorizeReminder = workspace.ReminderAccess(e.db)
		check(t, e.Recover())
	}
	reopen()
	execSQL(t, e, `CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT,'receipt fault'); END`)
	if err = e.Scan(); err == nil || !strings.Contains(err.Error(), "receipt fault") {
		t.Fatalf("missing injected failure: %v", err)
	}
	assert := func(want int) {
		t.Helper()
		var skipped, events, briefs, receipts int
		check(t, e.db.QueryRow(`SELECT count(*) FILTER(WHERE outcome='skipped'),count(*) FILTER(WHERE outcome<>'skipped'),
 (SELECT count(*) FROM personal_brief),(SELECT count(*) FROM inbox) FROM local_event WHERE kind='brief'`).Scan(&skipped, &events, &briefs, &receipts))
		if skipped != 1 || events != want || briefs != want || receipts != want {
			t.Fatal(skipped, events, briefs, receipts)
		}
	}
	assert(0)
	reopen()
	check(t, e.Scan())
	assert(0)
	now = now.Add(2 * time.Minute)
	check(t, e.Scan())
	assert(1)
	reopen()
	check(t, e.Scan())
	assert(1)
}

func TestSearchReminderAuthority(t *testing.T) {
	e := assignmentEngine(t, ":memory:")
	a, err := workspace.NewAgent(workspace.New(t.Context(), e.db), t.TempDir(), nil)
	check(t, err)
	configure(t, e, true)
	check(t, e.Scan())
	q := workspace.ChatQuery{Query: "SECRET", Kinds: []string{"event"}}
	p, err := a.SearchChat(q)
	check(t, err)
	if len(p.Hits) != 3 || p.Incomplete {
		t.Fatal(p)
	}
	execSQL(t, e, "INSERT INTO access_policy(version,policy,actor) VALUES(2,'{}','owner')")
	after, err := a.SearchChat(q)
	check(t, err)
	if len(after.Hits) != 0 || after.Incomplete {
		t.Fatalf("revoked event hits %d", len(after.Hits))
	}
	for _, h := range p.Hits {
		if _, err := a.OpenChatHit(h.Ref, h.Locator); err == nil {
			t.Fatal("revoked reminder")
		}
	}
}
