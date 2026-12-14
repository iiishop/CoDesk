package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"testing"
)

func TestCaptureSpeechActs(t *testing.T) {
	s := testWorkspace(t)
	type intentCase struct{ text, want string }
	cases := []intentCase{
		{"怎么把交流记录存成文档？", ""},
		{"请不要新建文档记录今天的面试", ""},
		{"请问如何新建文档记录今天的面试？", ""},
		{"新建文档怎么用？", ""},
		{"新建文档的用法", ""},
		{"请新建文档的步骤是什么？", ""},
		{"怎么新建文档记录今天的面试", ""},
		{"请记成笔记如何准备面试？", "document"},
		{"请记成笔记：举例：\n王强承诺周五给李梅发送计划。", "document"},
		{"新建文档的步骤是什么？", ""},
		{"“请新建文档记录今天的面试”", ""},
		{"举例：\n请新建文档记录今天的面试", ""},
		{"请记进时间线：今天完成面试。", "exchange"},
		{interview + "。下一轮该怎么准备？", "exchange"},
		{"请记成笔记：下一轮面试要准备哪些材料？", "document"},
		{"请把“下一轮面试要准备哪些材料？”记成笔记", "document"},
		{"请记成笔记：如何准备面试？\n明天和迦智面试。", "document"},
		{"请记进时间线：如何准备面试？", "exchange"},
		{"请记成笔记：记进时间线：如何准备面试？", "document"},
		{"记成笔记是什么意思？", ""},
		{"请问如何记成笔记：下一轮面试要准备哪些材料？", ""},
		{"请不要记成笔记：下一轮面试要准备哪些材料？", ""},
		{"“请记成笔记：下一轮面试要准备哪些材料？”", ""},
		{"请把下列内容存成文档：是否续约？", "document"},
		{"请问今天开会吗？", ""},
		{"如何记进时间线", ""},
		{"为了整理资料，怎么把交流记录存成文档？", ""},
		{"今天的会议决定了评审日期，是真的吗？", ""},
		{"今天会议定在周五。王强提到“存成文档”。", "exchange"},
		{"帮我查一下怎么存成文档", ""},
		{"请帮我查询：\n迦智的资料", ""},
		{"请不要存成文档：\n明天和迦智面试。", ""},
		{"请问存成文档的用法", ""},
		{"请帮我记成笔记，明天应该准备哪些材料？", "document"},
		{"请记成笔记：\n如何准备面试？", "document"},
		{"“记进时间线”只是举例", ""},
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
	}
	for _, prefix := range []string{"", "请", "麻烦", "请您", "能否", "麻烦你"} {
		for _, query := range []string{"帮我查一下迦智的资料", "检索迦智的资料", "帮我查一下存成文档的步骤"} {
			cases = append(cases, intentCase{prefix + query, ""})
		}
	}
	for _, tc := range cases {
		t.Run(tc.text, func(t *testing.T) {
			var batches int
			must(t, s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&batches))
			tool := ""
			if tc.want != "" {
				tool = `{"item":{"kind":"` + tc.want + `","id":"original","title":"例会"}}`
			}
			b := captureBatch(t, s, tc.text, tool)
			if tc.want == "" {
				if b.ID != "" {
					t.Fatalf("unexpected %s", b.State)
				}
				compensationCount(t, s, batches, "SELECT count(*) FROM proposal_batch")
				return
			}
			compensationCount(t, s, batches+1, "SELECT count(*) FROM proposal_batch")
			if b.State != "pending" || len(b.Items) != 1 || b.Items[0].Kind != tc.want || b.Items[0].Source == nil || b.Items[0].Source.Body != tc.text {
				t.Fatalf("want %s, got %s %+v", tc.want, b.State, b.Items)
			}
			src := b.Items[0].Source
			applied := reviewCapture(t, s, b, "apply")
			if applied.State != "applied" {
				t.Fatal(applied.State)
			}
			stored, err := s.Source(src.ID)
			must(t, err)
			if stored.Body != tc.text || stored.QuoteHash != sum([]byte(tc.text)) {
				t.Fatal(stored)
			}
			id := applied.Applied["original"].ID
			if tc.want == "document" {
				doc, err := s.GetDocument(id, 0)
				must(t, err)
				if doc.Markdown != tc.text {
					t.Fatal(doc.Markdown)
				}
			} else {
				ex, err := s.GetExchange(id)
				must(t, err)
				if ex.Body != tc.text {
					t.Fatal(ex.Body)
				}
			}
		})
	}
}

const promiseProposal = `{"item":{"promises":{"c":{"from":"王强","to":"李梅"}},"items":[
 {"id":"a","kind":"entity","title":"王强","profile":{"kind":"person"}},
 {"id":"b","kind":"entity","title":"李梅","profile":{"kind":"person"}},
 {"id":"original","kind":"exchange","title":"周五计划","participants":["@a","@b"]},
 {"id":"c","kind":"commitment","title":"计划","body":"周五给李梅发送计划","promisorId":"@a","promiseeId":"@b"}]}}`

func TestCapturePromiseScope(t *testing.T) {
	const raw = promiseProposal
	const action = "周五给李梅发送计划"
	rejected := testWorkspace(t)
	type promiseCase struct {
		text string
		want bool
	}
	cases := []promiseCase{
		{"王强承诺" + action, true},
		{"今天开了会。王强承诺" + action + "。", true},
		{"今天开了会。事实：\n王强承诺" + action + "。", true},
		{"王强承诺" + action + "。引用：\n随后撤回了。", true},
		{"王强承诺" + action + "。请帮我查询：\n随后撤回了。", true},
		{"王强承诺" + action + "。举例：\n随后撤回了。", true},
		{"请新建文档记录今天的会议。示例：\n王强承诺" + action, false},
		{"请新建文档记录今天的会议。示例：\n王强否认承诺" + action + "。\n事实：王强承诺" + action, true},
		{"举例：\n王强承诺" + action + "。\n事实：王强承诺" + action + "。", true},
		{"王强承诺" + action + "。举例：\n王强撤回了" + action + "的承诺。", true},
		{"王强承诺" + action + "。引用：\n王强否认承诺" + action, true},
		{"王强承诺" + action + "。请帮我查询：\n王强撤回了" + action, true},
		{"王强承诺" + action + "。举例：\n王强否认承诺" + action + "。\n事实：王强撤回了该承诺。", false},
		{"王强承诺" + action + "。随后撤回了。举例：\n王强重新承诺" + action, false},
		{"王强没有承诺" + action, false},
		{"王强否认曾经承诺" + action, false},
		{"王强承诺" + action + "。王强随后否认承诺" + action, false},
		{"请记录王强承诺" + action, true},
		{"今天开了会。举例：王强承诺" + action, false},
		{"王强可能承诺" + action, false},
		{"李梅向王强承诺" + action, false},
		{"王强承诺" + action + "，是真的吗？", false},
		{"王强承诺" + action + "。王强撤销了" + action + "的承诺。", false},
		{"王强承诺" + action + "。王强撤回了周五给张三发送计划的承诺。", true},
		{"王强承诺" + action + "。随后他收回了这项承诺。", false},
		{"王强承诺" + action + "。王强随后并未撤回。", true},
		{"王强承诺" + action + "。王强承诺周五给张三发送计划。随后撤回了。", true},
		{"王强承诺" + action + "。王强撤回了周一发报价的承诺。", true},
		{"王强承诺" + action + "。张三撤回了" + action + "的承诺。", true},
		{"王强承诺" + action + "。王强随后撤回了该承诺。", false},
		{"王强承诺" + action + "。王强承诺周一给李梅发送报价。随后撤回了。", true},
		{"王强否认承诺" + action + "。王强承诺" + action, true},
		{"王强承诺" + action + "。随后撤回了。王强重新承诺" + action, true},
		{"请记成笔记：王强承诺" + action + "吗？", false},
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
	}
	for _, sep := range []string{"，", "。", "；", "\n", ",", ";", "."} {
		cases = append(cases, promiseCase{"王强承诺" + action + sep + "但随后撤回了。", false},
			promiseCase{"王强承诺" + action + sep + "张三撤回了周一发报价的承诺。", true})
	}
	for _, tc := range cases {
		t.Run(tc.text, func(t *testing.T) {
			s := rejected
			if tc.want {
				s = testWorkspace(t)
			}
			c := conversation{s: s, types: map[string]bool{}, sources: map[string]Citation{}}
			_, err := c.prompt(ChatRequest{Question: tc.text})
			must(t, err)
			_, err = c.tool(t.Context(), "codesk_search", []byte(`{"query":"王强"}`))
			must(t, err)
			tool := raw
			if !tc.want {
				tool = strings.Replace(raw, `"promises"`, `"unsupported"`, 1)
			}
			_, err = c.tool(t.Context(), "codesk_stage", []byte(tool))
			if !tc.want {
				if len(c.items) != 0 || err != nil && !errors.Is(err, ErrConflict) {
					t.Fatal("unsupported commitment staged", err)
				}
				compensationCount(t, s, 0, "SELECT count(*) FROM proposal_batch")
				compensationCount(t, s, 0, "SELECT count(*) FROM commitment")
				return
			}
			must(t, err)
			must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, rand.Text()) }))
			compensationCount(t, s, 1, "SELECT count(*) FROM proposal_batch")
			b := reviewCapture(t, s, *c.result.Batch, "apply")
			cm, e := s.GetCommitment(b.Applied["c"].ID)
			must(t, e)
			ev, e := s.GetEvidence(cm.EvidenceID)
			must(t, e)
			if ev.Quote != tc.text {
				t.Fatal(ev.Quote)
			}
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
	const raw = `{"item":{"promises":{"c":{"from":"王强","to":"李梅"}},"items":[{"id":"c","kind":"commitment","title":"发送","body":"周五给李梅发送计划","promisorId":"a","promiseeId":"b"}]}}`
	_, err := c.stageTool([]byte(raw))
	must(t, err)
	if len(c.items) != 1 || len(c.items[0].References) != 2 {
		t.Fatal(c.items)
	}
}

func TestCaptureRequestedCarrier(t *testing.T) {
	s := testWorkspace(t)
	for _, req := range []struct{ head, kind string }{
		{"请新建文档", "document"}, {"请记成笔记", "document"}, {"请记进时间线", "exchange"},
	} {
		for _, sep := range []string{"", "：", "\n", ":\r\n"} {
			text := req.head + sep + "记录今天的面试"
			for j, tool := range []string{
				`{"item":{"kind":"exchange","id":"original","title":"面试","body":"今天的面试"}}`,
				`{"item":{"kind":"document","id":"original","title":"面试","markdown":"今天的面试"}}`,
			} {
				t.Run(text+"/"+[]string{"exchange", "document"}[j], func(t *testing.T) {
					b := captureBatch(t, s, text, tool)
					if b.State != "pending" || len(b.Items) != 1 || b.Items[0].Source == nil {
						t.Fatal(b)
					}
					applied := reviewCapture(t, s, b, "apply")
					ref := applied.Applied["original"]
					if ref.Kind != []string{"exchange", "document"}[j] || ref.ID == "" || ref.Revision != 1 {
						t.Fatalf("got %+v want %s", ref, []string{"exchange", "document"}[j])
					}
					src, err := s.Source(b.Items[0].Source.ID)
					must(t, err)
					if src.Body != text || src.QuoteHash != sum([]byte(text)) {
						t.Fatal(src)
					}
					if ref.Kind == "document" {
						d, err := s.GetDocument(ref.ID, 0)
						must(t, err)
						if d.Ref != ref || d.Markdown != "今天的面试" {
							t.Fatal(d)
						}
					} else {
						x, err := s.GetExchange(ref.ID)
						must(t, err)
						if x.Ref != ref || x.Body != "今天的面试" {
							t.Fatal(x)
						}
					}
				})
			}
		}
	}
}

func TestCaptureMixedScope(t *testing.T) {
	const fact = "今天开了会。"
	const promise = "王强承诺周五给李梅发送计划。"
	const original = `{"item":{"id":"original","kind":"exchange","title":"会议","body":"今天开了会。"}}`
	const additions = `{"item":{"items":[
 {"id":"a","kind":"entity","title":"王强","profile":{"kind":"person"}},
 {"id":"b","kind":"entity","title":"李梅","profile":{"kind":"person"}},
 {"id":"c","kind":"commitment","title":"计划","body":"周五给李梅发送计划","promisorId":"@a","promiseeId":"@b"}]}}`
	s := testWorkspace(t)
	cases := []string{
		"举例：\n" + promise + "\n事实：\n" + fact,
		"引用：\n" + promise + "\n\n" + fact,
		fact + "示例：\n第一项\n" + promise,
		fact + "请帮我查一下\n" + promise,
		fact + "以下是示例：\n" + promise,
		fact + "\n> " + promise,
		fact + "举例：\n" + promise + "\n引用：\n" + promise,
		fact + "引用：\n" + promise + "\n请帮我查询：\n" + promise,
		"举例：" + promise + "\n事实：" + fact,
		"请帮我查询：\n" + promise + "\n事实：" + fact,
		"引用：\n" + promise + "\n事实：" + fact,
		"举例：" + strings.TrimSuffix(promise, "。") + "，事实：" + fact,
		fact + "举例：\n第一项。\n" + promise,
		fact + "举例：\n请新建文档记录以下内容。\n" + promise,
		fact + "“" + promise + "”",
		fact + "请帮我查询：\n事实是否如下？\n" + promise,
	}
	for _, prefix := range []string{"举例", "请帮我查询", "引用"} {
		for _, sep := range []string{"：", "：\n", ":\r\n", "：\n  "} {
			cases = append(cases, fact+prefix+sep+promise)
		}
	}
	for _, text := range cases {
		t.Run(text, func(t *testing.T) {
			c := conversation{s: s, types: map[string]bool{}, sources: map[string]Citation{}}
			_, err := c.prompt(ChatRequest{Question: text})
			must(t, err)
			_, err = c.tool(t.Context(), "codesk_search", []byte(`{"query":"王强"}`))
			must(t, err)
			var before int
			must(t, s.db.QueryRow("SELECT count(*) FROM proposal_batch").Scan(&before))
			_, err = c.tool(t.Context(), "codesk_stage", []byte(strings.Replace(promiseProposal, `"from":"王强"`, `"from":""`, 1)))
			if !errors.Is(err, ErrConflict) || len(c.items) != 0 {
				t.Fatalf("expected atomic rejection, got %v items=%d", err, len(c.items))
			}
			compensationCount(t, s, before, "SELECT count(*) FROM proposal_batch")
			compensationCount(t, s, 0, "SELECT count(*) FROM commitment")
			compensationCount(t, s, 0, "SELECT count(*) FROM entity")
			// The same turn must still accept its independent fact after a failed group.
			_, err = c.tool(t.Context(), "codesk_stage", []byte(original))
			must(t, err)
			if len(c.items) != 1 || c.items[0].Source == nil {
				t.Fatal("lost independent fact")
			}
			// An invalid follow-up group must leave the earlier source intact.
			source := *c.items[0].Source
			_, err = c.tool(t.Context(), "codesk_stage", []byte(additions))
			if !errors.Is(err, ErrConflict) || len(c.items) != 1 || c.items[0].Source == nil || *c.items[0].Source != source {
				t.Fatal("follow-up group changed staged fact", err)
			}
			must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, rand.Text()) }))
			b := reviewCapture(t, s, *c.result.Batch, "apply")
			ref := b.Applied["original"]
			if ref.Kind != "exchange" || len(b.Applied) != 1 {
				t.Fatal(b.Applied)
			}
			x, err := s.GetExchange(ref.ID)
			must(t, err)
			src, err := s.Source(c.items[0].Source.ID)
			must(t, err)
			if x.Body != fact || src.Body != text || src.QuoteHash != sum([]byte(text)) {
				t.Fatal(x, src)
			}
			compensationCount(t, s, before+1, "SELECT count(*) FROM proposal_batch")
			compensationCount(t, s, 0, "SELECT count(*) FROM commitment")
		})
	}
}
