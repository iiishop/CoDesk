package workspace

import (
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"slices"
	"strings"
	"testing"
)

// Model fixtures supply a tool request, not a result. All data, permissions,
// continuations and receipts go through the same service as the desktop.
func (d *identityDesk) nextLookup(t *testing.T, p ChatPlan, task, item string) ChatPlan {
	t.Helper()
	ans := d.model(`{"lookup":`+item+`}`, p)
	if !ans.Lookup || ans.Batch != nil || ans.Canvas {
		t.Fatal(ans)
	}
	q := p.Request
	q.Task, q.LookupOf, q.Token = task, q.Task, ""
	q.Sources = nil
	q.Memory = nil
	next, e := d.PlanChat(q)
	must(t, e)
	if next.Request.Token == "" || len(d.wire) > 0 {
		t.Fatal("lookup dispatch drift", next)
	}
	return next
}
func TestActiveAudiencePi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	cto, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "合成技术负责人"})
	must(t, e)
	team, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "合成部门成员"})
	must(t, e)
	shared := []string{cto.Ref.ID, team.Ref.ID}
	people := [][]string{nil, {cto.Ref.ID}, shared}
	cat, e := d.AccessCatalog()
	must(t, e)
	var bindings []AccessBinding
	for i, ids := range people {
		doc, e := d.s.SaveDocument(DocumentDraft{Title: "合成范围", Markdown: fmt.Sprintf("联验资料%d", i)})
		must(t, e)
		bindings = append(bindings, AccessBinding{Ref: access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}, Override: &ids, AI: "models", Models: []string{cat.Channel}})
	}
	grant := func(b []AccessBinding) {
		c, e := d.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = b
		v, e := d.PreviewAccess(c.Draft)
		must(t, e)
		must(t, d.ConfirmAccess(v.Token))
	}
	grant(bindings)
	d.send(d.plan("privateHistory", "联验资料私人原话"))
	var stale ChatPlan
	for j, ids := range [][]string{nil, {cto.Ref.ID}, {team.Ref.ID}, shared} {
		task := fmt.Sprint("scope", j)
		q := d.plan(task, "联验资料如何？").Request
		q.Token = ""
		q.Audience = ids
		p, e := d.PlanChat(q)
		must(t, e)
		if len(p.Parts)+len(p.Context) > 0 {
			t.Fatal("silent first search")
		}
		purpose := "selected"
		if j == 0 {
			purpose = "private"
		}
		next := d.nextLookup(t, p, task+"next", `{"scope":"workspace","purpose":"`+purpose+`","query":"联验资料","history":"联验资料"}`)
		raw, e := chatInput(q.Question, next.Parts, next.Context)
		must(t, e)
		if strings.Contains(raw, "私人原话") != (j == 0) {
			t.Fatal(raw)
		}
		for k := range people {
			if strings.Contains(raw, fmt.Sprint("联验资料", k)) != (k == 2 || j == 0 || j == 1 && k == 1) {
				t.Fatal(j, k, raw)
			}
		}
		wrong := next.Request
		wrong.Audience = []string{d.person}
		wrong.Confirmed = true
		if _, e = d.Chat(wrong); e == nil || len(d.wire) != 0 {
			t.Fatal("audience swap dispatched")
		}
		wrong.Confirmed = false
		wrong.Token = ""
		wrong.Memory = nil
		wrong.Sources = nil
		if _, e = d.PlanChat(wrong); e == nil {
			t.Fatal("audience swap continued")
		}
		q = next.Request
		q.Token = ""
		q.Memory = nil
		q.Sources = nil
		next, e = d.PlanChat(q)
		must(t, e)
		if j < 3 {
			d.send(next)
		} else {
			stale = next
		}
	}
	grant(nil)
	stale.Request.Confirmed = true
	if _, e = d.Chat(stale.Request); e == nil || len(d.wire) > 0 {
		t.Fatal("revoked stale result dispatched")
	}
}

func TestActiveProjectPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	org, e := d.s.SaveEntity(EntityDraft{Kind: "organization", Name: "合成大学", Aliases: []Alias{{Text: "高校联络处"}}})
	must(t, e)
	p, e := d.s.SaveEntity(EntityDraft{Kind: "project", Name: "联合实验室"})
	must(t, e)
	who, e := d.s.SaveEntity(EntityDraft{Kind: "person", Name: "校方林某"})
	must(t, e)
	members := []string{who.Ref.ID, d.person}
	meeting, e := d.s.SaveExchange(ExchangeDraft{Title: "合成会议", Body: "高校联络处联合实验室，等校方林某答复", Participants: members, OccurredAt: "2026-11-03T10:00:00Z"})
	must(t, e)
	_, e = d.s.db.Exec("INSERT INTO work_item VALUES('lab',1,'卡在场地审批','跟进','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0)")
	must(t, e)
	refs := []Ref{meeting.Ref, {"work_item", "lab", 1}}
	for j, body := range []string{"校方核实场地", "本人补交预算表"} {
		c, e := d.s.SaveCommitment(CommitmentDraft{PromisorID: members[j], PromiseeID: members[1-j], Body: body, Status: "agreed", ExchangeID: meeting.Ref.ID})
		must(t, e)
		refs = append(refs, c.Ref)
	}
	for _, r := range refs {
		_, e = d.s.LinkObjects(LinkDraft{p.Ref, r, "evidence"})
		must(t, e)
	}
	cat, e := d.AccessCatalog()
	must(t, e)
	for _, r := range append(refs, org.Ref, p.Ref, who.Ref, Ref{"entity", d.person, 1}) {
		cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{cat.Channel}})
	}
	v, e := d.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	d.send(d.plan("origin", "联合实验室由高校联络处对接，最初预计春季开工。"))
	d.session, e = d.SwitchChatSession(d.session, "")
	must(t, e)
	const question = "上次跟高校聊的联合实验室现在卡在哪，等谁答复？"
	h := d.nextLookup(t, d.plan("question", question), "memory", `{"purpose":"private","scope":"history","query":"联合实验室"}`)
	if len(h.Context) != 1 || h.Context[0].ID != "morigin" {
		t.Fatal(h)
	}
	a := d.nextLookup(t, h, "alias", `{"purpose":"private","scope":"workspace","query":"高校联络处"}`)
	if !slices.Contains(a.Parts, "高校联络处") || slices.Contains(a.Parts, "卡在场地审批") {
		t.Fatal(a.Parts)
	}
	w := d.nextLookup(t, a, "progress", `{"purpose":"private","scope":"project","query":"联合实验室","kinds":["work","meetings"]}`)
	if !slices.Contains(w.Parts, "卡在场地审批") || !strings.Contains(strings.Join(w.Parts, ""), "等校方林某") {
		t.Fatal(w.Parts)
	}
	d.send(w)
	const follow = "那我答应他们什么了？"
	old := d.nextLookup(t, d.plan("follow", follow), "resolve", `{"purpose":"private","scope":"history","query":"联合实验室"}`)
	if !slices.ContainsFunc(old.Context, func(x ChatExcerpt) bool { return x.Text == question }) {
		t.Fatal(old)
	}
	promises := d.nextLookup(t, old, "promises", `{"purpose":"private","scope":"project","query":"联合实验室","kinds":["commitments","people"]}`)
	if !slices.Contains(promises.Parts, "本人补交预算表") || !slices.Contains(promises.Parts, "校方核实场地") {
		t.Fatal(promises)
	}
	d.send(promises)
	must(t, d.SetChatMemory("morigin", h.Request.Channel, "forget"))
	last := d.lookupTerm(t, "forgotten", "春季计划", "{\"scope\":\"history\",\"query\":\"春季开工\"}")
	if len(last.Context) > 0 {
		t.Fatal(last)
	}
}

func TestPrivateTemporaryAndIllegal(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	before := jobRows(t, d.s)
	const q = "请起草联合实验室示意图"
	for idx, tc := range []struct{ item, want string }{
		{`{"temporary":"draft"}`, "draft"},
		{`{"temporary":"canvas","canvas":{"target":"new","title":"预览","changes":[{"action":"heading","label":"预览"},{"action":"node","label":"联合实验室"}]}}`, "canvas"},
		{`{"temporary":"canvas","canvas":{"target":"last","changes":[{"action":"removeLine"}]}}`, ""},
		{`{"assignment":true,"temporary":"draft"}`, ""},
		{`{"lookup":{"scope":"history","query":"联合实验室"}}`, ""},
		{`{"identity":{"action":"correct","name":"没有证据"}}`, ""},
	} {
		a := d.model(tc.item, d.plan(fmt.Sprint("temp", idx), q))
		if a.Temporary != tc.want || a.Canvas != (tc.want == "canvas") || a.Lookup || a.Assignment || a.Batch != nil || a.RetryReview != (tc.want == "") {
			t.Fatal(idx, a)
		}
	}
	if a := d.model(`{"assignment":true}`, d.plan("assign", q)); !a.Assignment || a.Canvas || a.Batch != nil {
		t.Fatal(a)
	}
	if jobRows(t, d.s) != before {
		t.Fatal("unconfirmed business write")
	}
	var n int
	must(t, d.s.db.QueryRow("SELECT count(*) FROM canvas").Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
}

func TestAutomaticPageExclusionsPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	c, e := d.AccessCatalog()
	must(t, e)
	var excluded access.Ref
	for i := 0; i < 10; i++ {
		doc, e := d.s.SaveDocument(DocumentDraft{Title: "资料", Markdown: fmt.Sprintf("合成翻页%02d", i)})
		must(t, e)
		root := access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}
		if i == 3 {
			excluded = root
		}
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: root, AI: "models", Models: []string{c.Channel}})
	}
	v, e := d.PreviewAccess(c.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	q := d.plan("paging", "看看资料").Request
	q.Token = ""
	q.Excluded = []access.Ref{excluded}
	p, e := d.PlanChat(q)
	must(t, e)
	first := d.nextLookup(t, p, "page1", `{"purpose":"private","scope":"workspace","query":"合成翻页"}`)
	if len(first.Parts) != 8 || !first.Incomplete {
		t.Fatal(first)
	}
	second := d.nextLookup(t, first, "page2", `{"purpose":"private","scope":"workspace","query":"合成翻页","offset":8}`)
	q = second.Request
	q.Token = ""
	q.Excluded = nil
	q.Sources = nil
	second, e = d.PlanChat(q)
	must(t, e)
	if len(second.Parts) != 1 || second.Incomplete || !slices.Contains(second.Request.Excluded, excluded) {
		t.Fatal(second)
	}
	seen := map[string]bool{}
	for _, part := range append(slices.Clone(first.Parts), second.Parts...) {
		if seen[part] || part == "合成翻页03" {
			t.Fatal(part)
		}
		seen[part] = true
	}
	d.send(second)
	for task, next := range map[string]string{"paging": "page1", "page1": "page2"} {
		r, e := d.ChatReviewStatus(task)
		must(t, e)
		if r.State != "continued" || r.NextTask != next {
			t.Fatal(r)
		}
	}
}

func TestAutomaticMemoryLateAppendPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	for j, tc := range []struct{ remember, changed bool }{{true, false}, {false, false}, {true, true}} {
		q := d.plan(fmt.Sprint("late", j), fmt.Sprint("实验室原话", j)).Request
		q.Token = ""
		q.IncludeHistory = tc.remember
		p, e := d.PlanChat(q)
		must(t, e)
		p.Request.Confirmed = true
		_, e = d.Chat(p.Request)
		must(t, e)
		if len(d.wire) != 1 {
			t.Fatal("unexpected dispatch count")
		}
		<-d.wire
		msg := ChatMessage{ID: "m" + q.Task, Task: q.Task, Sender: "user", Text: q.Question}
		if tc.changed {
			msg.Text += "被替换"
		}
		must(t, d.AppendChatMessage(q.SessionID, msg))
		check := func(want int) {
			t.Helper()
			var n int
			must(t, d.s.db.QueryRow("SELECT count(*) FROM agent_memory WHERE message=? AND channel=?", msg.ID, q.Channel).Scan(&n))
			if n != want {
				t.Fatalf("case %d: late memory grant count %d want %d", j, n, want)
			}
		}
		if tc.remember && !tc.changed {
			check(1)
			must(t, d.SetChatMemory(msg.ID, q.Channel, "forget"))
			must(t, d.AppendChatMessage(q.SessionID, msg))
			msg.ID += "copy"
			must(t, d.AppendChatMessage(q.SessionID, msg))
		}
		check(0)
	}
}

func TestSentinelWorkspacePages(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, suffix string
		counts       [3]int
	}{
		{"short", "", [3]int{8, 1, 0}},
		{"1100", strings.Repeat("甲", 1100), [3]int{4, 4, 1}},
		{"1200", strings.Repeat("甲", 1200), [3]int{4, 4, 1}},
		// Quotes are escaped both in chatInput and in the Pi message.
		{"quoted", strings.Repeat(`"`, 1000), [3]int{3, 3, 3}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := identityTestDesk(t, false)
			c, e := d.AccessCatalog()
			must(t, e)
			var excluded access.Ref
			for i := 0; i < 10; i++ {
				doc, e := d.s.SaveDocument(DocumentDraft{Title: "资料", Markdown: fmt.Sprintf("合成翻页%02d", i) + tc.suffix})
				must(t, e)
				root := access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}
				if i == 3 {
					excluded = root
				}
				c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: root, AI: "models", Models: []string{c.Channel}})
			}
			v, e := d.PreviewAccess(c.Draft)
			must(t, e)
			must(t, d.ConfirmAccess(v.Token))
			q := d.plan("paging", "帮我逐条列出合成翻页资料。").Request
			q.Token = ""
			q.Excluded = []access.Ref{excluded}
			p, e := d.PlanChat(q)
			must(t, e)
			seen := map[string]bool{}
			for page, count := range tc.counts {
				p = d.nextLookup(t, p, fmt.Sprint("page", page), fmt.Sprintf(`{"purpose":"private","scope":"workspace","query":"合成翻页","offset":%d}`, 8*page))
				t.Logf("offset=%d parts=%d incomplete=%v", 8*page, len(p.Parts), p.Incomplete)
				if len(p.Parts) != count || p.Incomplete != (len(seen)+count < 9) {
					t.Errorf("offset %d: expected %d parts and incomplete=%v", 8*page, count, len(seen)+count < 9)
				}
				for _, part := range p.Parts {
					id := strings.TrimSuffix(part, tc.suffix)
					if !strings.HasPrefix(id, "合成翻页") || !strings.HasSuffix(part, tc.suffix) || seen[id] || id == "合成翻页03" {
						t.Fatal("duplicate or excluded", id)
					}
					seen[id] = true
				}
			}
			d.send(p)
			if len(seen) != 9 {
				t.Errorf("retrieved %d/9, seen %v", len(seen), seen)
			}
		})
	}
}
func TestSentinelHistoryPages(t *testing.T) {
	t.Parallel()
	for _, size := range []int{0, 700, -1} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			d := identityTestDesk(t, false)
			for j := 0; j < 6; j++ {
				n := size
				if n < 0 {
					n = []int{100, 700, 100, 0, 700, 700}[j]
				}
				d.send(d.plan(fmt.Sprint("seed", j), fmt.Sprintf("合成纪要%02d", j)+strings.Repeat("甲", n)))
			}
			var e error
			d.session, e = d.SwitchChatSession(d.session, "")
			must(t, e)
			q := d.plan("paging", "请列出此前的合成纪要。").Request
			q.Token = ""
			q.Excluded = []access.Ref{{Kind: "chat", ID: "mseed3"}}
			p, e := d.PlanChat(q)
			must(t, e)
			want := []string{"mseed5", "mseed4", "mseed2", "mseed1", "mseed0"}
			counts := map[int][]int{0: {4, 1}, 700: {1, 1, 1, 1, 1}, -1: {1, 2, 2}}[size]
			seen := map[string]bool{}
			for page := 0; page < 6; page++ {
				p = d.nextLookup(t, p, fmt.Sprint("page", page), fmt.Sprintf(`{"purpose":"private","scope":"history","query":"合成纪要","offset":%d}`, 4*page))
				t.Logf("offset=%d memory=%v incomplete=%v", page*4, p.Request.Memory, p.Incomplete)
				count := 0
				if page < len(counts) {
					count = counts[page]
				}
				if !slices.Equal(p.Request.Memory, want[:count]) || p.Incomplete != (page+1 < len(counts)) || p.page.Gap || (p.Incomplete && p.page.Next != 4*(page+1)) {
					t.Fatalf("history page %d: %v %+v", page, p.Request.Memory, p.page)
				}
				want = want[count:]
				for _, v := range p.Context {
					if seen[v.ID] || v.ID == "mseed3" {
						t.Fatal("duplicate or excluded", v.ID)
					}
					seen[v.ID] = true
				}
			}
			d.send(p)
			if len(seen) != 5 {
				t.Errorf("retrieved %d/5, seen %v", len(seen), seen)
			}
		})
	}
}

func TestHistoryFixedSourcesAndStop(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	c, e := d.AccessCatalog()
	must(t, e)
	var ids []string
	for i := 0; i < 4; i++ {
		doc, e := d.s.SaveDocument(DocumentDraft{Title: "手选", Markdown: fmt.Sprint(i) + strings.Repeat("乙", 1100)})
		must(t, e)
		ids = append(ids, doc.Ref.ID)
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}, AI: "models", Models: []string{c.Channel}})
	}
	v, e := d.PreviewAccess(c.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	c, e = d.AccessCatalog()
	must(t, e)
	var manual []access.Ref
	for _, item := range c.Items {
		if item.Selectable && item.Ref.Kind == "paragraph" && slices.Contains(ids, item.Ref.ID) {
			manual = append(manual, item.Ref)
		}
	}
	if len(manual) != 4 {
		t.Fatal(manual)
	}
	for i, n := range []int{200, 800, 200} {
		d.send(d.plan(fmt.Sprint("prior", i), fmt.Sprint("位移纪要", i)+strings.Repeat("甲", n)))
	}
	q := d.plan("start", "请列出位移纪要").Request
	q.Token = ""
	q.Sources = manual
	p, e := d.PlanChat(q)
	must(t, e)
	for i, id := range []string{"mprior2", "mprior0"} {
		ans := d.model(fmt.Sprintf(`{"lookup":{"purpose":"private","scope":"history","query":"位移纪要","offset":%d}}`, 4*i), p)
		if !ans.Lookup {
			t.Fatal(ans)
		}
		q.LookupOf, q.Task = q.Task, fmt.Sprint("fixed", i)
		p, e = d.PlanChat(q)
		must(t, e)
		if !slices.Equal(p.Request.Sources, manual) || !slices.Equal(p.Request.Memory, []string{id}) || !p.Incomplete || !p.page.Gap || p.page.Next != 4*(1-i) {
			t.Fatalf("fixed page %d %v %+v", i, p.Request.Memory, p.page)
		}
	}
	d.send(p)
	stale := d.lookupTerm(t, "stop", "再查位移纪要", `{"scope":"history","query":"位移纪要"}`)
	if !d.CancelChat(stale.Request.Task) {
		t.Fatal("pending preview not stopped")
	}
	stale.Request.Confirmed = true
	if _, e = d.Chat(stale.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("stopped ticket sent")
	}
}

func TestPageNoFitAndExhaustion(t *testing.T) {
	q := ChatRequest{Question: "合成资料", LookupOf: "lookup"}
	for _, offset := range []int{0, 4, 8} {
		got, page, e := historyPage(q, modelLookup{Scope: "history", Offset: offset}, nil, []ChatExcerpt{{ID: "large", Text: strings.Repeat("甲", 1400)}})
		must(t, e)
		if len(got) != 0 || !page.Gap || page.Next != 0 {
			t.Fatalf("impossible entry advertised a page or false completion: %+v", page)
		}
	}
	got, page, e := historyPage(q, modelLookup{Scope: "history"}, nil, nil)
	must(t, e)
	if len(got) != 0 || page.incomplete() {
		t.Fatal("empty authorized set must not imply restricted hits")
	}
}

func TestWorkspaceParagraphBudgetPi(t *testing.T) {
	t.Parallel()
	const term = "竹林纪要"
	const short = term + "短段"
	boundary := term + strings.Repeat("A", 4096-len(term))
	tail := strings.Repeat("B", 4200) + term
	chinese := term + strings.Repeat("项目已完成。", 230)
	oversized := term + strings.Repeat("A", 21000-len(term))
	for _, tc := range []struct {
		name, body                string
		mixed, exclude, deny, gap bool
		want                      []string
	}{
		{name: "4096", body: boundary, want: []string{boundary}},
		{name: "4097", body: boundary + "A", want: []string{boundary + "A"}},
		{name: "match beyond 4096", body: tail, want: []string{tail}},
		{name: "mixed", body: chinese, mixed: true, want: []string{chinese, short}},
		{name: "oversized", body: oversized, gap: true},
		{name: "skip oversized", body: oversized, mixed: true, gap: true, want: []string{short}},
		{name: "excluded", body: chinese, mixed: true, exclude: true, want: []string{short}},
		{name: "not granted", body: oversized, mixed: true, deny: true, want: []string{short}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := identityTestDesk(t, false)
			c, e := d.AccessCatalog()
			must(t, e)
			add := func(text string, grant bool) access.Ref {
				doc, e := d.s.SaveDocument(DocumentDraft{Title: "合成", Markdown: text})
				must(t, e)
				ref := access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: doc.Ref.Revision}
				if grant {
					c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: ref, AI: "models", Models: []string{c.Channel}})
				}
				return ref
			}
			if tc.mixed {
				add(short, true)
			}
			root := add(tc.body, !tc.deny)
			preview, e := d.PreviewAccess(c.Draft)
			must(t, e)
			must(t, d.ConfirmAccess(preview.Token))
			q := d.plan("auto", "竹林纪要讲了什么？").Request
			q.Token = ""
			if tc.exclude {
				q.Excluded = []access.Ref{root}
			}
			first, e := d.PlanChat(q)
			must(t, e)
			p := d.nextLookup(t, first, "result", `{"purpose":"private","scope":"workspace","query":"竹林纪要"}`)
			d.send(p)
			if !slices.Equal(p.Parts, tc.want) || len(p.Request.Sources) != len(tc.want) || p.Incomplete != tc.gap || p.page != (lookupPage{Roster: rosterScope{Checked: true}, Gap: tc.gap}) {
				t.Fatalf("bytes=%d parts=%d incomplete=%t page=%+v", len(tc.body), len(p.Parts), p.Incomplete, p.page)
			}
		})
	}
}
