package workspace

import (
	"strings"
	"testing"
)

func TestCaptureSpeechActs(t *testing.T) {
	s := testWorkspace(t)
	batches := 0
	for _, tc := range []struct{ text, want string }{
		{"怎么把交流记录存成文档？", ""},
		{"请问今天开会吗？", ""},
		{"如何记进时间线", ""},
		{"为了整理资料，怎么把交流记录存成文档？", ""},
		{"今天的会议决定了评审日期，是真的吗？", ""},
		{"今天会议定在周五。王强提到“存成文档”。", "exchange"},
		{"帮我查一下怎么存成文档", ""},
		{"帮我查一下存成文档的步骤", ""},
		{"请问，如何存成文档？", ""},
		{"请记一条交流：今天讨论了如何提高收益。", "exchange"},
		{"“存成文档”是什么意思？", ""},
		{"请解释「记成笔记」这个指令", ""},
		{"不要把交流记录存成文档", ""},
		{"今天的会议决定了是否续约的评审日期，定在周五。", "exchange"},
		{"请把今天的例会存成文档", "document"},
		{"能帮我把会议纪要存成文档吗？", "document"},
		{"今天例会改到周五。怎么存成文档？", "exchange"},
		{"今天例会改到周五，请问怎么准备？", "exchange"},
		{"今天例会改到周五。请记进时间线。如何存成文档？", "exchange"},
		{"请把“是否续约？”记成笔记", "document"},
		{"存成文档：" + interview + "。下一轮该怎么准备？", "document"},
	} {
		t.Run(tc.text, func(t *testing.T) {
			b := captureBatch(t, s, tc.text, `{"item":{"kind":"exchange","id":"original","title":"例会"}}`)
			if tc.want == "" {
				if b.ID != "" {
					t.Fatalf("unexpected %s", b.State)
				}
				compensationCount(t, s, batches, "SELECT count(*) FROM proposal_batch")
				return
			}
			batches++
			if b.State != "pending" || len(b.Items) != 1 || b.Items[0].Kind != tc.want || b.Items[0].Source == nil || b.Items[0].Source.Body != tc.text {
				t.Fatalf("want %s, got %s %+v", tc.want, b.State, b.Items)
			}
		})
	}
}

func TestCapturePromiseScope(t *testing.T) {
	const raw = `{"item":{"items":[
 {"id":"a","kind":"entity","title":"王强","profile":{"kind":"person"}},
 {"id":"b","kind":"entity","title":"李梅","profile":{"kind":"person"}},
 {"id":"original","kind":"exchange","title":"周五计划","participants":["@a","@b"]},
 {"id":"c","kind":"commitment","title":"计划","body":"周五给李梅发送计划","promisorId":"@a","promiseeId":"@b"}]}}`
	const action = "周五给李梅发送计划"
	rejected := testWorkspace(t)
	for _, tc := range []struct {
		text string
		want bool
	}{
		{"王强承诺" + action, true},
		{"王强没有承诺" + action, false},
		{"王强否认曾经承诺" + action, false},
		{"王强承诺" + action + "。王强随后否认承诺" + action, false},
		{"请记录王强承诺" + action, true},
		{"今天开了会。举例：王强承诺" + action, false},
		{"王强可能承诺" + action, false},
		{"李梅向王强承诺" + action, false},
		{"王强承诺" + action + "，是真的吗？", false},
		{"王强承诺" + action + "，但随后撤回了。", false},
		{"若评审通过，王强承诺" + action, false},
		{"王强承诺：" + action, true},
		{"王强承诺" + action + "，下一步怎么准备？", true},
		{"王强承诺不在" + action, false},
		{"王强承诺周一回复。有人建议" + action, false},
		{"王强承诺周一回复，周五给李梅发送计划尚未确认", false},
		{"王强谈到张三承诺" + action, false},
		{"王强承诺张三" + action, false},
		{"王强否认“王强承诺" + action + "”", false},
		{"王强见了李梅。王强承诺" + action + "吗？", false},
		{"王强没有承诺周一回复。王强承诺" + action, true},
		{"王强承诺" + action + "。怎么准备？", true},
		{"王强向李梅承诺" + action, true},
	} {
		t.Run(tc.text, func(t *testing.T) {
			if !tc.want {
				c := conversation{s: rejected, question: tc.text, searches: []string{"王强"}}
				_, err := c.stageTool([]byte(raw))
				if len(c.items) != 0 {
					t.Fatal("unsupported commitment staged", err)
				}
				compensationCount(t, rejected, 0, "SELECT count(*) FROM commitment")
				return
			}
			s := testWorkspace(t)
			b := reviewCapture(t, s, captureBatch(t, s, tc.text, raw), "apply")
			cm, e := s.GetCommitment(b.Applied["c"].ID)
			must(t, e)
			if cm.Status != "agreed" || cm.Body != action || cm.PromisorID != b.Applied["a"].ID || cm.PromiseeID != b.Applied["b"].ID {
				t.Fatal(cm)
			}
		})
	}
	c := conversation{question: "王强承诺" + action, searches: []string{"王强"}}
	_, err := c.stageTool([]byte(strings.Replace(raw, `"@a","promiseeId":"@b"`, `"@b","promiseeId":"@a"`, 1)))
	if err == nil || len(c.items) != 0 {
		t.Fatal("swapped parties")
	}
}

func TestCaptureSearchedParties(t *testing.T) {
	c := conversation{question: "王强承诺周五给李梅发送计划", searches: []string{"王强", "李梅"}}
	c.result.Evidence.Objects = []SearchHit{{Ref: Ref{"entity", "a", 1}, Title: "王强"}, {Ref: Ref{"entity", "b", 2}, Title: "李梅"}}
	const raw = `{"item":{"id":"c","kind":"commitment","title":"发送","body":"周五给李梅发送计划","promisorId":"a","promiseeId":"b"}}`
	_, err := c.stageTool([]byte(raw))
	must(t, err)
	if len(c.items) != 1 || len(c.items[0].References) != 2 {
		t.Fatal(c.items)
	}
}
