package workspace

import (
	"encoding/json"
	"fmt"
	"github.com/iiishop/CoDesk/internal/events"
	"strings"
	"testing"
)

func TestBatch(t *testing.T) {
	for _, scenario := range []string{"undo", "conflict", "skip", "manual"} {
		t.Run(scenario, func(t *testing.T) {
			s := testWorkspace(t)
			r, e := s.Archive(ImportFile{Operation: "src", Name: "A.txt", Folder: "root", Data: []byte("交付风险")})
			must(t, e)
			hits, e := s.Recall("风险")
			must(t, e)
			c := hits[0]
			if scenario == "conflict" {
				c.QuoteHash = "forged"
			}
			b, e := s.Stage("proposal begin", StageRequest{Task: "t", Operation: "begin"})
			must(t, e)
			for _, i := range []BatchItem{
				{Kind: "knowledge_type", ID: "type", Title: "风险", Aliases: []string{"隐患"}, Body: "延期风险", Fields: []Field{{Key: "范围", Kind: "text", Required: true}}},
				{Kind: "knowledge_record", ID: "risk", Title: "交付", Type: "@type", Values: map[string]Value{"范围": {Text: "交付", Layer: "fact", Chunk: c.ID, Hash: c.QuoteHash}}},
				{Kind: "entry", ID: "move", Title: "B.txt", Entry: r.Entry, Base: 1, Folder: "root"},
			} {
				q := StageRequest{Task: "t", Operation: i.ID, ID: b.ID, Rev: b.Rev, Item: &i}
				b, e = s.Stage("proposal stage", q)
				must(t, e)
				replay, e := s.Stage("proposal stage", q)
				must(t, e)
				if replay.Rev != b.Rev {
					t.Fatal(replay)
				}
			}
			b, e = s.Stage("proposal submit", StageRequest{Task: "t", Operation: "submit", ID: b.ID, Rev: b.Rev})
			must(t, e)
			q := Review{Operation: "accept", ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: "apply"}
			if scenario == "skip" {
				q.Skip = []string{"type"}
			}
			b, e = s.ReviewBatch(q)
			must(t, e)
			matches, e := s.SuggestType("隐患")
			must(t, e)
			if scenario == "conflict" {
				if b.State != "conflicted" || len(matches) != 0 {
					t.Fatal(b)
				}
				return
			}
			if scenario == "skip" {
				if len(matches) != 0 || len(b.Skipped) != 2 {
					t.Fatal(b)
				}
				return
			}
			if b.State != "applied" || len(matches) != 1 {
				t.Fatal(b)
			}
			engine := events.New(s.db)
			ev, e := engine.Timeline(events.Filter{TargetType: "knowledge_type", TargetID: matches[0].ID})
			must(t, e)
			if len(ev) != 1 {
				t.Fatal(ev)
			}
			trace, e := engine.Trace(ev[0].ID)
			must(t, e)
			if len(trace.Edges) != 3 {
				t.Fatal(trace)
			}
			if scenario == "manual" {
				must(t, s.MoveEntry(r.Entry, "root", "manual", 2))
			}
			q = Review{Operation: "undo", ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: "revert"}
			b, e = s.ReviewBatch(q)
			must(t, e)
			replay, e := s.ReviewBatch(q)
			must(t, e)
			if b.Rev != replay.Rev || b.Compensation != replay.Compensation {
				t.Fatal(replay)
			}
			var name string
			must(t, s.db.QueryRow("SELECT alias FROM entry WHERE id=?", r.Entry).Scan(&name))
			matches, e = s.SuggestType("隐患")
			must(t, e)
			if scenario == "manual" {
				if b.Compensation == "" || name != "manual" || len(matches) != 1 {
					t.Fatal(b)
				}
				draft, e := s.ShowBatch(b.Compensation)
				must(t, e)
				move, risk := draft.Restores["move"], draft.Restores["risk"]
				if len(draft.Restores) != 3 || !move.Modified || risk.Modified || move.Stale || !strings.Contains(move.Current, "manual") || !strings.Contains(move.Proposed, "A.txt") || !strings.Contains(risk.Current, "交付") || risk.Proposed != `{"deleted":true}` {
					t.Fatal("missing compensation values", draft.Restores)
				}
				pending, e := s.Stage("proposal submit", StageRequest{Task: draft.Task, ID: draft.ID, Rev: draft.Rev, Operation: "resubmit"})
				must(t, e)
				result, e := s.ReviewBatch(Review{Action: "apply", ID: pending.ID, Rev: pending.Rev, Digest: pending.Digest, Operation: "confirm"})
				must(t, e)
				if result.State != "applied" {
					t.Fatal(result)
				}
				must(t, s.db.QueryRow("SELECT alias FROM entry WHERE id=?", r.Entry).Scan(&name))
				if name != "A.txt" {
					t.Fatal(name)
				}
				return
			}
			if name != "A.txt" || b.State != "reverted" || len(matches) != 0 {
				t.Fatal(name, b)
			}
		})
	}
}
func TestReviewBindsStoredContent(t *testing.T) {
	s := testWorkspace(t)
	b, e := s.Stage("proposal begin", StageRequest{Task: "fixture", Operation: "a"})
	must(t, e)
	b, e = s.Stage("proposal stage", StageRequest{Task: "fixture", Operation: "b", ID: b.ID, Rev: b.Rev, Item: &BatchItem{Kind: "knowledge_type", ID: "t", Title: "风险", Body: "风险定义", Fields: []Field{{Key: "金额", Kind: "number", Required: true}}}})
	must(t, e)
	b, e = s.Stage("proposal submit", StageRequest{Task: "fixture", Operation: "c", ID: b.ID, Rev: b.Rev})
	must(t, e)
	_, e = s.db.Exec("UPDATE proposal_item SET payload=json_set(payload,'$.title','另一类型') WHERE batch=?", b.ID)
	must(t, e)
	if _, e = s.ReviewBatch(Review{Action: "apply", ID: b.ID, Operation: "review", Rev: b.Rev, Digest: b.Digest}); e == nil {
		t.Fatal("applied altered payload")
	}
}
func TestTypedLinks(t *testing.T) {
	s := testWorkspace(t)
	r, e := s.Archive(ImportFile{Operation: "src", Name: "a.txt", Folder: "root", Data: []byte("评级高风险")})
	must(t, e)
	hits, e := s.Recall("风险")
	must(t, e)
	c := hits[0]
	b, e := s.Stage("proposal begin", StageRequest{Task: "type", Operation: "begin"})
	must(t, e)
	ref, e := json.Marshal(r.Ref)
	must(t, e)
	var items []BatchItem
	must(t, json.Unmarshal([]byte(fmt.Sprintf(`[
 {"id":"t","kind":"knowledge_type","title":"风险","body":"风险评估","fields":[{"key":"等级","kind":"enum","options":["高","低"],"required":true},{"key":"来源","kind":"object","required":true}]},
 {"id":"r","kind":"knowledge_record","title":"延期","type":"@t","values":{"等级":{"layer":"fact","text":"高","chunkId":%q,"quoteHash":%q},"来源":{"layer":"fact","ref":%s,"chunkId":%q,"quoteHash":%q}}},
 {"id":"l","kind":"object_link","title":"引用","link":{"source":{"kind":"knowledge_record","id":"@r","revision":1},"target":%s,"role":"evidence"}}
 ]`, c.ID, c.QuoteHash, ref, c.ID, c.QuoteHash, ref)), &items))
	for _, i := range items {
		b, e = s.Stage("proposal stage", StageRequest{Task: b.Task, ID: b.ID, Rev: b.Rev, Operation: i.ID, Item: &i})
		must(t, e)
	}
	b, e = s.Stage("proposal submit", StageRequest{Task: b.Task, ID: b.ID, Rev: b.Rev, Operation: "submit"})
	must(t, e)
	b, e = s.ReviewBatch(Review{Action: "apply", Operation: "approve", ID: b.ID, Rev: b.Rev, Digest: b.Digest})
	must(t, e)
	if b.State != "applied" {
		t.Fatal(b)
	}
	links, e := s.ListLinks("document", r.Ref.ID)
	must(t, e)
	if len(links) != 1 {
		t.Fatal(links)
	}
	back, e := s.ListLinks("knowledge_record", links[0].Source.ID)
	must(t, e)
	if len(back) != 1 {
		t.Fatal(back)
	}
	b, e = s.ReviewBatch(Review{Action: "revert", Operation: "undo", ID: b.ID, Rev: b.Rev, Digest: b.Digest})
	must(t, e)
	links, e = s.ListLinks("document", r.Ref.ID)
	must(t, e)
	if b.State != "reverted" || len(links) != 0 {
		t.Fatal(b, links)
	}
}

func TestBatchConflictChoices(t *testing.T) {
	for _, mode := range []string{"keep_both", "keep_existing", "use_new", "stale", "nested"} {
		t.Run(mode, func(t *testing.T) {
			nested := mode == "nested"
			if nested {
				mode = "keep_both"
			}
			s := testWorkspace(t)
			files, e := s.ArchiveBatch([]ImportFile{{Operation: "a", Name: "a.txt", Folder: "root", Data: []byte("承诺周五交付")}, {Operation: "b", Name: "b.txt", Folder: "root", Data: []byte("周五无法交付")}})
			must(t, e)
			record := func(idx int, typ string) BatchItem {
				c, e := s.ListChunks(files[idx].Result.Ref.ID, 0)
				must(t, e)
				return BatchItem{ID: "ship", Kind: "knowledge_record", Type: typ, Title: "交付计划", Values: map[string]Value{"时间": {Layer: "fact", Text: c[0].Body, Chunk: c[0].ID, Hash: c[0].QuoteHash}}}
			}
			submit := func(task string, items ...BatchItem) Batch {
				q := StageRequest{Task: task, Operation: task + "-begin"}
				b, e := s.Stage("proposal begin", q)
				must(t, e)
				for _, i := range items {
					b, e = s.Stage("proposal stage", StageRequest{Task: task, Operation: task + i.ID, ID: b.ID, Rev: b.Rev, Item: &i})
					must(t, e)
				}
				b, e = s.Stage("proposal submit", StageRequest{Task: task, Operation: task + "-end", ID: b.ID, Rev: b.Rev})
				must(t, e)
				return b
			}
			review := func(b Batch, action, choice string) Batch {
				q := Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: b.Task + action, Action: action}
				if choice != "" {
					q.Resolutions = map[string]string{"ship": choice}
				}
				b, e := s.ReviewBatch(q)
				must(t, e)
				return b
			}
			initial := submit("first", BatchItem{ID: "type", Kind: "knowledge_type", Title: "交付进度", Body: "计划", Fields: []Field{{Key: "时间", Kind: "text", Required: true}}}, record(0, "@type"))
			review(initial, "apply", "")
			list := func() []BatchItem { r, e := s.ListRecords(RecordFilter{}); must(t, e); return r }
			old := list()[0]
			update := record(1, old.Type)
			b := submit("second", update)
			detail, e := s.ShowBatch(b.ID)
			must(t, e)
			i := detail.Items[0]
			if i.Before == nil || i.Before.ID != old.ID || i.Before.Rev != old.Base || detail.Citations[i.Before.Values["时间"].Chunk].Body != "承诺周五交付" || detail.Citations[i.Values["时间"].Chunk].Body != "周五无法交付" {
				t.Fatal("missing two-sided evidence", detail)
			}
			for _, bad := range []map[string]string{{"ship": "overwrite"}, {"ship": "use_new", "extra": "keep_both"}} {
				if _, e = s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: "invalid", Action: "apply", Resolutions: bad}); e == nil {
					t.Fatal("accepted invalid choice")
				}
			}
			if _, e = s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: "missing", Action: "apply"}); e == nil {
				t.Fatal("silent overwrite")
			}
			if mode == "stale" {
				next := submit("concurrent", update)
				review(next, "apply", "use_new")
				if review(b, "apply", "use_new").State != "conflicted" || list()[0].Base != 2 {
					t.Fatal("lost update")
				}
				refreshed, e := s.ShowBatch(b.ID)
				must(t, e)
				if refreshed.Latest["ship"].Rev != 2 || refreshed.Items[0].Before.Rev != 1 {
					t.Fatal("lost before/current distinction")
				}
				return
			}
			b = review(b, "apply", mode)
			if b.State != "applied" {
				t.Fatal(b)
			}
			rows := list()
			switch mode {
			case "keep_both":
				if len(rows) != 2 || rows[0].Values["时间"].Layer != "inference" || rows[1].ID != old.ID {
					t.Fatal(rows)
				}
			case "keep_existing":
				if len(b.Skipped) != 1 || len(rows) != 1 || rows[0].Base != 1 {
					t.Fatal(b, rows)
				}
			case "use_new":
				if len(rows) != 1 || rows[0].ID != old.ID || rows[0].Base != 2 || rows[0].Values["时间"].Text != "周五无法交付" {
					t.Fatal(rows)
				}
			}
			result, e := s.ShowBatch(b.ID)
			must(t, e)
			if result.Resolutions["ship"] != mode {
				t.Fatal("choice not persisted")
			}
			if nested {
				inference := rows[0]
				edit := record(0, inference.Type)
				edit.Title = inference.Title
				revised := review(submit("revise-risk", edit), "apply", "use_new")
				review(revised, "revert", "")
				var count int
				must(t, s.db.QueryRow("SELECT count(*) FROM evidence_ref WHERE owner=? AND owner_rev=3 AND stance='contradict'", inference.ID).Scan(&count))
				if count != 1 {
					t.Fatal("lost counter-evidence on rollback")
				}
				// A subsequent edit invalidates the first rollback even if the content now matches.
				if review(b, "revert", "").Compensation == "" {
					t.Fatal("overwrote a later revision")
				}
				return
			}
			b = review(b, "revert", "")
			rows = list()
			if b.State != "reverted" || len(rows) != 1 || rows[0].ID != old.ID || rows[0].Values["时间"] != old.Values["时间"] {
				t.Fatal(b, rows)
			}
			if mode == "use_new" {
				hist, e := s.RecordHistory(old.ID)
				must(t, e)
				if len(hist) != 3 || rows[0].Base != 3 {
					t.Fatal(hist)
				}
				var count int
				must(t, s.db.QueryRow("SELECT count(*) FROM evidence_ref WHERE owner=? AND owner_rev=3 AND chunk_id=?", old.ID, old.Values["时间"].Chunk).Scan(&count))
				if count != 1 {
					t.Fatal("missing restored evidence")
				}
			}
		})
	}
}
