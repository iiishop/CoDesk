package workspace

import (
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
)

func TestChatSearchActivity(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	exec := func(sql string) { t.Helper(); _, e := s.db.Exec(sql); must(t, e) }
	search := func(q ChatQuery, n int, gap bool) ChatPage {
		t.Helper()
		p, e := a.SearchChat(q)
		must(t, e)
		if p.Incomplete != gap || len(p.Hits) != n {
			t.Fatalf("%+v got %d partial %v", q, len(p.Hits), p.Incomplete)
		}
		return p
	}
	exec(`INSERT INTO work_item VALUES('task',1,'合成计划','复核','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0);
 INSERT INTO proposal_batch VALUES('batch','t','owner',1,'pending','绝密',NULL);
 INSERT INTO event_batch VALUES('closed',1,1,1),('open',2,2,0);
 WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<53)
 INSERT INTO local_event(id,provider_id,source_type,source_key,kind,subject_type,subject_id,revision,snapshot,occurred_at,received_at,outcome)
 SELECT 'e'||i,'local','work_item','绝密'||i,'change','work_item','task',1,'绝密',i,i,'triggered' FROM n;
 INSERT INTO inbox(effect_key,event_id,batch_id,created_at) SELECT '绝密'||id,id,'closed',occurred_at FROM local_event;
 INSERT INTO inbox(effect_key,event_id,batch_id,created_at) VALUES('hidden','e1','open',1);`)
	search(ChatQuery{Query: "不存在"}, 0, false)
	search(ChatQuery{Query: "绝密"}, 0, false)
	search(ChatQuery{Query: "不存在", Kinds: []string{"future"}}, 0, true)
	pending := search(ChatQuery{Query: "待审批", Kinds: []string{"workbench"}}, 1, false).Hits[0]
	detail, e := a.OpenChatHit(pending.Ref, pending.Locator)
	must(t, e)
	if detail.Hit.State != "pending" || strings.Contains(detail.Body, "绝密") {
		t.Fatal(detail)
	}
	exec("UPDATE proposal_batch SET state='applied', rev=2")
	if _, e = a.OpenChatHit(pending.Ref, pending.Locator); e != access.ErrRestricted {
		t.Fatal(e)
	}
	for _, k := range []string{"event", "inbox"} {
		q := ChatQuery{Query: "合成计划 新进展", Kinds: []string{k}}
		first := search(q, 50, false)
		q.Cursor = first.Next
		last := search(q, 3, false)
		seen := map[access.Ref]bool{}
		for _, h := range append(first.Hits, last.Hits...) {
			if seen[h.Ref] || strings.Contains(h.Ref.ID, "绝密") {
				t.Fatal(h)
			}
			seen[h.Ref] = true
		}
		if last.Next != "" || len(seen) != 53 {
			t.Fatal(last.Next)
		}
		q.Cursor = ""
		q.Excluded = []access.Ref{{Kind: "work_item", ID: "task"}}
		search(q, 0, false)
	}
	exec(`UPDATE local_event SET schema_version=2 WHERE id='e1'`)
	search(ChatQuery{Query: "不存在"}, 0, true)
	search(ChatQuery{Query: "不存在", Kinds: []string{"inbox"}}, 0, true)
	search(ChatQuery{Query: "不存在", Kinds: []string{"event"}, Excluded: []access.Ref{{Kind: "work_item", ID: "task"}}}, 0, false)
	search(ChatQuery{Query: "不存在", Kinds: []string{"event"}, From: 2}, 0, false)
	exec(`UPDATE local_event SET schema_version=1;
 UPDATE inbox SET summary_id='group' WHERE event_id IN ('e1','e2') AND batch_id='closed';
 INSERT INTO inbox(effect_key,batch_id,created_at,count) VALUES('group','closed',1,2);
 INSERT INTO event_cursor VALUES('private','绝密',1,1,1);
 UPDATE local_event SET provider_id='remote',subject_type='external',subject_id='private',kind='change' WHERE id='e2'`)
	q := ChatQuery{Kinds: []string{"inbox"}, Query: "2 条新提醒", States: []string{"unread"}}
	h := search(q, 1, false).Hits[0]
	v, e := a.OpenChatHit(h.Ref, h.Locator)
	must(t, e)
	if !strings.Contains(v.Body, "合成计划") || strings.Contains(v.Body, "绝密") {
		t.Fatal(v)
	}
	exec("UPDATE event_cursor SET authorized=0")
	search(q, 0, false)
	if _, e = a.OpenChatHit(h.Ref, h.Locator); e != access.ErrRestricted {
		t.Fatal(e)
	}
	exec("UPDATE local_event SET schema_version=2 WHERE id='e2'")
	search(ChatQuery{Query: "绝密"}, 0, false)
	exec("UPDATE inbox SET read_at=9 WHERE effect_key='group'")
	h = search(ChatQuery{Query: "合成计划", Kinds: []string{"inbox"}, States: []string{"read"}}, 1, false).Hits[0]
	exec("UPDATE work_item SET deleted=1 WHERE id='task'")
	if _, e = a.OpenChatHit(h.Ref, h.Locator); e != access.ErrRestricted {
		t.Fatal(e)
	}
	search(ChatQuery{Query: "合成计划", Kinds: []string{"event", "inbox"}}, 0, false)
}
