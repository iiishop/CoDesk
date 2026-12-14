package workspace

import (
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
)

func TestSentinelPrevious(t *testing.T) {
	t.Parallel()
	for _, search := range []bool{false, true} {
		name := "plain"
		if search {
			name = "lookup"
		}
		t.Run(name, func(t *testing.T) {
			d := identityTestDesk(t, false)
			d.send(d.plan("old", "上个月还在谈培训班的预算。"))
			p := d.plan("recent", "校企共建的研究基地还差哪边点头？")
			if search {
				p = d.nextLookup(t, p, "supplement", `{"scope":"workspace","purpose":"private","query":"研究基地"}`)
			}
			d.send(p)
			q := d.nextLookup(t, d.plan("follow", "轮到咱们兑现哪件事了？"), "resolve", `{"scope":"lastStatement","purpose":"private"}`)
			d.send(q)
			if len(q.Context) != 1 || q.Context[0].ID != "mrecent" {
				t.Errorf("expected mrecent, got %+v", q.Context)
			}
		})
	}
}

// The only relevant manual permission here belongs to the intermediate
// lookup, not the original question or the final lookup.
func TestCompletedLookupBarrier(t *testing.T) {
	for _, mode := range []string{"forget", "exclude", "revoke"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			d := identityTestDesk(t, false)
			doc, e := d.s.SaveDocument(DocumentDraft{Title: "合成", Markdown: "研究基地计划"})
			must(t, e)
			ref := access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}
			grant := func(enabled bool) {
				cat, e := d.AccessCatalog()
				must(t, e)
				cat.Draft.Bindings = nil
				if enabled {
					cat.Draft.Bindings = []AccessBinding{{Ref: ref, AI: "models", Models: []string{cat.Channel}}}
				}
				v, e := d.PreviewAccess(cat.Draft)
				must(t, e)
				must(t, d.ConfirmAccess(v.Token))
			}
			grant(true)
			d.send(d.plan("old", "不相关的旧话"))
			first := d.nextLookup(t, d.plan("recent", "研究基地还差什么？"), "mid", `{"scope":"workspace","purpose":"private","query":"研究基地"}`)
			if len(first.Request.Sources) != 1 {
				t.Fatal(first)
			}
			last := d.nextLookup(t, first, "end", `{"scope":"workspace","purpose":"private","query":"无关索引"}`)
			if len(last.Parts) != 0 {
				t.Fatal(last)
			}
			d.send(last)
			p := d.lookup(t, "before", "刚才那句呢？", "lastStatement")
			if len(p.Context) != 1 || p.Context[0].ID != "mrecent" {
				t.Fatal(p)
			}
			q := p.Request
			q.Token = ""
			q.Memory = nil
			switch mode {
			case "forget":
				must(t, d.SetChatMemory("mrecent", q.Channel, "forget"))
			case "revoke":
				grant(false)
			case "exclude":
				q.Excluded = []access.Ref{first.Request.Sources[0]}
			}
			if mode != "exclude" {
				p.Request.Confirmed = true
				if _, e = d.Chat(p.Request); e == nil || len(d.wire) != 0 {
					t.Fatal("stale ticket dispatched")
				}
			}
			if mode == "revoke" {
				p = d.lookup(t, "renewed", q.Question, "lastStatement")
			} else {
				p, e = d.PlanChat(q)
				must(t, e)
			}
			if len(p.Context) != 0 || len(p.Request.Memory) != 0 {
				t.Fatal("fell back", p)
			}
			d.send(p)
		})
	}
}
