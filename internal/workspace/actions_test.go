package workspace

import (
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
