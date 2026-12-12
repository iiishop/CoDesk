package workspace

import (
	"github.com/iiishop/CoDesk/internal/events"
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
				{Kind: "knowledge_type", ID: "type", Title: "风险", Aliases: []string{"隐患"}, Body: "延期风险", Fields: []Field{{"范围", "text", true}}},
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
	b, e = s.Stage("proposal stage", StageRequest{Task: "fixture", Operation: "b", ID: b.ID, Rev: b.Rev, Item: &BatchItem{Kind: "knowledge_type", ID: "t", Title: "风险", Body: "风险定义", Fields: []Field{{"金额", "number", true}}}})
	must(t, e)
	b, e = s.Stage("proposal submit", StageRequest{Task: "fixture", Operation: "c", ID: b.ID, Rev: b.Rev})
	must(t, e)
	_, e = s.db.Exec("UPDATE proposal_item SET payload=json_set(payload,'$.title','另一类型') WHERE batch=?", b.ID)
	must(t, e)
	if _, e = s.ReviewBatch(Review{Action: "apply", ID: b.ID, Operation: "review", Rev: b.Rev, Digest: b.Digest}); e == nil {
		t.Fatal("applied altered payload")
	}
}
