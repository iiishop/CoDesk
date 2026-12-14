package workspace

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestSentinelActions(t *testing.T) {
	for _, stage := range []bool{false, true} {
		t.Run(fmt.Sprintf("model_stage_%v", stage), func(t *testing.T) {
			d := identityTestDesk(t, stage)
			for i, text := range []string{"我叫王总", "我叫张经理", "我叫李医生", "我叫李师傅", "我叫王代驾", "我叫张三走", "我叫王送餐", "我叫李接单", "我叫张值班", "我叫车接送", "我叫周同学", "我叫林甲回家", "我叫钱主任", "本人叫吴老师"} {
				ans := d.send(d.plan(fmt.Sprint("action", i), text))
				if ans.Batch != nil || ans.RetryReview || ans.Text != "收到。" || !strings.Contains(ans.ReviewNote, "姓名") {
					t.Errorf("%s: unexpected outcome %v %s", text, ans.Batch != nil, ans.ReviewNote)
				}
			}
			var count int
			must(t, d.s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&count))
			if count != 0 {
				t.Errorf("action batches: %d", count)
			}
			me, e := d.s.ResolveEntity(d.person)
			must(t, e)
			if len(me.Aliases) != 0 {
				t.Fatal(me.Aliases)
			}
			ans := d.send(d.plan("explicit", "我的姓名是禤知远"))
			if ans.Batch == nil {
				t.Fatal("missing clarification response")
			}
			reviewCapture(t, d.s, *ans.Batch, "apply")
			me, e = d.s.ResolveEntity(d.person)
			must(t, e)
			if len(me.Aliases) != 1 || me.Aliases[0].Text != "禤知远" {
				t.Fatal(me.Aliases)
			}
		})
	}
}

// Construct a legacy pending review as it would have been stored before
// the intent check. The signed payload itself is consistent.
func TestLegacyAmbiguousNameCannotBeApplied(t *testing.T) {
	checkLegacyAlias(t, "张三走")
}

func checkLegacyAlias(t *testing.T, name string) {
	s := testWorkspace(t)
	me, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "本人"})
	must(t, e)
	c := conversation{s: s, question: "我叫林甲", stamp: "2026-12-13T12:00:00+08:00"}
	must(t, c.proposeName())
	c.question = "我叫" + name
	src := c.items[1].Source
	src.Body = c.question
	src.End = len(c.question)
	src.QuoteHash = sum([]byte(c.question))
	c.items[1].Body = c.question
	must(t, c.bindName(name))
	must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, "legacy") }))
	b := c.result.Batch
	_, err := s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: "apply", Operation: "legacyapply"})
	if !errors.Is(err, ErrConflict) {
		t.Fatal("accepted ambiguous legacy alias", err)
	}
	after, e := s.ResolveEntity(me.Ref.ID)
	must(t, e)
	if len(after.Aliases) != 0 {
		t.Fatal(after.Aliases)
	}
	reviewCapture(t, s, *b, "reject")
}
