package workspace

import (
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestLocalSearchLiveOrigins(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	p, e := s.SaveEntity(EntityDraft{Kind: "project", Name: "合成项目"})
	must(t, e)
	_, e = s.db.Exec("INSERT INTO work_item VALUES('task',1,'合成计划','复核','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0)")
	must(t, e)
	_, e = s.LinkObjects(LinkDraft{p.Ref, Ref{"work_item", "task", 1}, "related"})
	must(t, e)
	lookup := func(kind, query string) ChatHit {
		t.Helper()
		page, e := a.SearchChat(ChatQuery{Kinds: []string{kind}, Query: query})
		must(t, e)
		if len(page.Hits) != 1 {
			t.Fatalf("%s: %+v", kind, page)
		}
		return page.Hits[0]
	}
	w := lookup("work_item", "复核")
	if w.State != "blocked" || w.At == 0 {
		t.Errorf("no state or time %+v", w)
	}
	link := lookup("project_link", "合成项目 合成计划")
	if link.Anchor == nil || link.Anchor.ID != p.Ref.ID {
		t.Fatal(link)
	}
	for _, tc := range []struct {
		from, until int64
		status      string
		count       int
	}{{w.At, w.At + 1, "blocked", 1}, {0, w.At, "blocked", 0}, {w.At + 1, 0, "blocked", 0}, {0, 0, "done", 0}} {
		page, e := a.SearchChat(ChatQuery{Query: "复核", Kinds: []string{"work_item"}, From: tc.from, Until: tc.until, States: []string{tc.status}})
		must(t, e)
		if len(page.Hits) != tc.count {
			t.Fatal(page)
		}
	}

	d, e := s.SaveDocument(DocumentDraft{Title: "合成", Markdown: "记录甲\n\n记录乙"})
	must(t, e)
	hit := lookup("paragraph", "记录乙")
	page, e := a.SearchChat(ChatQuery{Query: "记录", Excluded: []access.Ref{hit.Ref}, Kinds: []string{"document", "paragraph"}})
	must(t, e)
	if len(page.Hits) != 1 || page.Hits[0].Ref.Part != "1" {
		t.Fatal(page)
	}
	v, e := a.OpenChatHit(hit.Ref, hit.Locator)
	must(t, e)
	if v.Body != "记录乙" {
		t.Fatal(v)
	}
	d.Markdown = "更新"
	_, e = s.SaveDocument(d.DocumentDraft)
	must(t, e)
	if v, e = a.OpenChatHit(hit.Ref, hit.Locator); e == nil || v.Body != "" {
		t.Fatal("stale hit")
	}
	if hit.Ref.Part != "2" || hit.Ref.ID != d.Ref.ID {
		t.Fatal(hit)
	}
}

func TestChatLookupPerformance(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, e = s.db.Exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000)
 INSERT INTO document SELECT printf('doc%04d',n),1,0 FROM seq;
 INSERT INTO document_revision SELECT id,1,'合成计划','甲项目复核 '||id,'2026-11-02T01:00:00Z' FROM document;`)
	must(t, e)
	q := ChatQuery{Query: "甲项目", Kinds: []string{"document"}}
	started := time.Now()
	seen := map[string]bool{}
	for n := 1; n <= 20; n++ {
		page, e := a.SearchChat(q)
		must(t, e)
		if n == 1 {
			t.Log("1000 documents first page", time.Since(started))
		}
		for _, h := range page.Hits {
			if seen[h.Ref.ID] {
				t.Fatal(h)
			}
			seen[h.Ref.ID] = true
		}
		q.Cursor = page.Next
		if q.Cursor == "" {
			break
		}
	}
	if len(seen) != 1000 || !seen[fmt.Sprintf("doc%04d", 1000)] {
		t.Fatal(len(seen))
	}
	t.Log("1000 documents all pages", time.Since(started))
}

func TestChatSemanticRevocation(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	archived, e := s.Archive(ImportFile{Operation: "one", Folder: "root", Name: "合成.txt", Data: []byte("文档内容只有甲组")})
	must(t, e)
	q := ChatQuery{Kinds: []string{"document"}, Query: "相关语义", Semantic: true}
	page, e := a.SearchChat(q)
	must(t, e)
	if len(page.Hits) != 0 || page.Mode != "keyword" {
		t.Fatal(page)
	}
	vector, e := unit([]float32{1, 0})
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO settings(key,value) VALUES('embedding.active','fixture');
 INSERT INTO embedding SELECT 'fixture',quote_hash,? FROM current_chunk WHERE doc=?`, vector, archived.Ref.ID)
	must(t, e)
	_, e = s.db.Exec(`
 INSERT INTO embedding VALUES('fixture',?,?)`, sum([]byte(q.Query)), vector)
	must(t, e)
	page, e = a.SearchChat(q)
	must(t, e)
	if len(page.Hits) != 1 || page.Mode != "hybrid" {
		t.Fatal(page)
	}
	hit := page.Hits[0]
	orig, e := a.OpenChatHit(hit.Ref, hit.Locator)
	must(t, e)
	if orig.Body != "文档内容只有甲组" {
		t.Fatal(orig)
	}
	q.Excluded = []access.Ref{hit.Ref}
	page, e = a.SearchChat(q)
	must(t, e)
	if len(page.Hits) != 0 {
		t.Fatal("excluded vector hit")
	}
	must(t, s.DeleteObject(archived.Ref))
	q.Excluded = nil
	page, e = a.SearchChat(q)
	must(t, e)
	if len(page.Hits) != 0 {
		t.Fatal("retired vector hit")
	}
	if v, e := a.OpenChatHit(hit.Ref, hit.Locator); e == nil || v.Body != "" {
		t.Fatal("retired body")
	}
}

func TestChatProcessReopen(t *testing.T) {
	path := os.Getenv("CODESK_TEST_CHAT_REOPEN")
	child := path != ""
	if !child {
		path = t.TempDir()
	} else {
		marker, err := os.ReadFile(filepath.Join(path, ".synthetic-session"))
		must(t, err)
		if len(marker) == 0 || string(marker) != os.Getenv("CODESK_TEST_SESSION") {
			t.Fatal("unknown fixture")
		}
	}
	db, e := store.Open(t.Context(), filepath.Join(path, store.Filename))
	must(t, e)
	a, e := NewAgent(New(t.Context(), db), path, nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	if child {
		defer func() { must(t, db.Close()) }()
		if h.SessionID != os.Getenv("CODESK_TEST_SESSION") || len(h.Messages) != 1 || h.Messages[0].Text != "合成历史" {
			t.Fatal(h)
		}
		result, e := a.SearchChat(ChatQuery{Kinds: []string{"chat"}, Query: "合成历史"})
		must(t, e)
		if len(result.Hits) != 1 {
			t.Fatal(result)
		}
		hit := result.Hits[0]
		v, e := a.OpenChatHit(hit.Ref, hit.Locator)
		must(t, e)
		if v.Body != h.Messages[0].Text || v.Hit.SessionID != h.SessionID {
			t.Fatal(v)
		}
		if _, e = a.ClearChatHistory(h.SessionID); e != nil {
			t.Fatal(e)
		}
		if v, e := a.OpenChatHit(hit.Ref, hit.Locator); e == nil || v.Body != "" {
			t.Fatal("clear leaked old message")
		}
		return
	}
	id, e := a.SwitchChatSession(h.SessionID, "")
	must(t, e)
	must(t, a.AppendChatMessage(id, ChatMessage{ID: "u", Sender: "user", Text: "合成历史"}))
	must(t, db.Close())
	must(t, os.WriteFile(filepath.Join(path, ".synthetic-session"), []byte(id), 0600))
	exe, e := os.Executable()
	must(t, e)
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestChatProcessReopen$", "-test.v")
	cmd.Env = append(os.Environ(), "CODESK_TEST_CHAT_REOPEN="+path, "CODESK_TEST_SESSION="+id)
	data, e := cmd.CombinedOutput()
	if e != nil || !strings.Contains(string(data), "--- PASS: TestChatProcessReopen") {
		t.Fatalf("child %v %s", e, data)
	}
}

func TestChatDepartmentReportPi(t *testing.T) {
	s := testWorkspace(t)
	a, requests := assignmentAgent(t, s)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲公司"})
	must(t, e)
	team, e := s.SaveEntity(EntityDraft{Kind: "team", Name: "研发办公室", OrganizationID: org.Ref.ID})
	must(t, e)
	members := []string{}
	for _, name := range []string{"林某", "王某"} {
		person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: name, Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, DepartmentID: team.Ref.ID, IsCurrent: true}}})
		must(t, e)
		members = append(members, person.Ref.ID)
	}
	var chosen, other Ref
	for j, title := range []string{"等回复样机", "NEVER_OTHER"} {
		p, e := s.SaveEntity(EntityDraft{Kind: "project", Name: "甲项目"})
		must(t, e)
		if j == 0 {
			chosen = p.Ref
		} else {
			other = p.Ref
		}
		id := fmt.Sprint("task", j)
		_, e = s.db.Exec("INSERT INTO work_item VALUES(?,1,?,'跟进','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0)", id, title)
		must(t, e)
		_, e = s.LinkObjects(LinkDraft{p.Ref, Ref{"work_item", id, 1}, "related"})
		must(t, e)
	}
	meeting, e := s.SaveExchange(ExchangeDraft{Title: "项目会议", Body: "甲项目会上林某答应寄件", Participants: members, OccurredAt: "2026-11-03T10:00:00Z"})
	must(t, e)
	promise, e := s.SaveCommitment(CommitmentDraft{PromisorID: members[0], PromiseeID: members[1], Body: "承诺寄出样件", Status: "agreed", ExchangeID: meeting.Ref.ID})
	must(t, e)
	doc, e := s.SaveDocument(DocumentDraft{Title: "会议附件", Markdown: "核实物流\n\nNEVER_LOCAL"})
	must(t, e)
	for _, ref := range []Ref{doc.Ref, meeting.Ref, promise.Ref} {
		_, e = s.LinkObjects(LinkDraft{chosen, ref, "evidence"})
		must(t, e)
	}
	page, e := a.SearchChat(ChatQuery{Kinds: []string{"project_link"}, Query: "甲项目"})
	must(t, e)
	if len(page.Hits) != 2 || page.Hits[0].Anchor.ID == page.Hits[1].Anchor.ID {
		t.Fatal(page)
	}
	var work string
	for _, h := range page.Hits {
		if h.Anchor.ID == chosen.ID {
			work = h.Ref.ID
		}
	}
	if work != "task0" {
		t.Fatal(work)
	}
	c, e := a.AccessCatalog()
	must(t, e)
	selected := map[string]string{work: "title", chosen.ID: "name", members[0]: "name", members[1]: "name", meeting.Ref.ID: "", promise.Ref.ID: "", doc.Ref.ID: "1"}
	var refs []access.Ref
	for _, item := range c.Items {
		r := item.Ref
		part, ok := selected[r.ID]
		if !ok || r.Part != "" && part != r.Part {
			continue
		}
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}, Override: &members})
		if item.Selectable && part == r.Part {
			refs = append(refs, r)
		}
	}
	if len(refs) != len(selected) {
		t.Fatal(refs)
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	req := ReportRequest{Version: c.Draft.Version, Channel: c.Channel, Audience: members, Confirmed: true, Refs: refs}
	history, e := a.GetChatHistory()
	must(t, e)
	opts, _, _, e := a.config.Target(t.Context())
	must(t, e)
	chat := ChatRequest{Task: "project", Scope: "private", Question: "查甲项目上次会上谁答应了什么、哪些事项还等回复，给部门整理一版", SessionID: history.SessionID, Model: opts.Model, BaseURL: opts.BaseURL, Channel: c.Channel, Version: c.Draft.Version}
	lookup := modelLookup{Scope: "project", Query: "甲项目", Kinds: []string{"work", "waits", "commitments", "people", "meetings", "documents"}, Latest: true}
	lookupFixture(t, s, &chat, lookup)
	plan, e := a.PlanChat(chat)
	must(t, e)
	for _, ref := range refs {
		if !slices.Contains(plan.Request.Sources, ref) {
			t.Errorf("missing %v in %v", ref, plan.Parts)
		}
	}
	if strings.Contains(strings.Join(plan.Parts, " "), "NEVER_") || len(requests) > 0 {
		t.Fatal("unsafe preview")
	}
	without := chat
	without.Excluded = []access.Ref{{Kind: "exchange", ID: meeting.Ref.ID, Revision: 1}}
	reduced, e := a.PlanChat(without)
	must(t, e)
	for _, r := range reduced.Request.Sources {
		if r.ID == meeting.Ref.ID || r.ID == promise.Ref.ID {
			t.Fatal("excluded evidence returned", r)
		}
	}
	req.Refs = plan.Request.Sources
	result, e := a.GenerateReport(req)
	must(t, e)
	if len(requests) != 1 {
		t.Fatal(len(requests))
	}
	raw := <-requests
	idx := slices.IndexFunc(req.Refs, func(r access.Ref) bool { return r.ID == promise.Ref.ID })
	if idx < 0 || !strings.Contains(raw, fmt.Sprintf("林某（来源 %d 的承诺方", idx+1)) || !strings.Contains(raw, fmt.Sprintf("王某（来源 %d 的受诺方", idx+1)) {
		t.Fatal("report lost commitment roles", raw)
	}
	for _, text := range []string{"甲项目", "王某", "林某", "等回复样机", "答应寄件", "承诺寄出样件", "核实物流"} {
		if !strings.Contains(raw, text) || strings.Contains(raw, "NEVER_") {
			t.Fatal(raw)
		}
	}
	page, e = a.SearchChat(ChatQuery{Kinds: []string{"report"}, Query: "核实物流"})
	must(t, e)
	if len(page.Hits) != 1 {
		t.Fatal(page)
	}
	h := page.Hits[0]
	original, e := a.OpenChatHit(h.Ref, h.Locator)
	must(t, e)
	if original.Body != result.Body {
		t.Fatal(original)
	}
	c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: "entity", ID: other.ID, Revision: 1}, AI: "models", Models: []string{c.Channel}, Override: &members})
	v, e = a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	chat.Version = c.Draft.Version
	lookupFixture(t, s, &chat, lookup)
	uncertain, e := a.PlanChat(chat)
	must(t, e)
	if !uncertain.Incomplete || len(uncertain.Request.Sources) > 0 || len(uncertain.Context) > 0 || len(requests) > 0 {
		t.Fatal("guessed project", uncertain)
	}
	chat.Sources = []access.Ref{{Kind: "field", ID: chosen.ID, Revision: 1, Part: "name"}}
	resolved, e := a.PlanChat(chat)
	must(t, e)
	if !slices.Equal(resolved.Parts, plan.Parts) {
		t.Fatal("changed project", resolved.Parts)
	}
	c.Draft.Bindings = nil
	v, e = a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	if old, e := a.OpenChatHit(h.Ref, h.Locator); e == nil || old.Body != "" {
		t.Fatal("revoked hit")
	}
	if body, e := a.ExportReport(result.Token); e == nil || body != "" {
		t.Fatal("revoked export")
	}
	if _, e := a.GenerateReport(req); e == nil || len(requests) > 0 {
		t.Fatal("revoked call")
	}
}

func TestProjectLinkCoverage(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	p, e := d.s.SaveEntity(EntityDraft{Kind: "project", Name: "种植试点", Aliases: []Alias{{Text: "育 苗"}, {Text: "育苗中心"}, {Text: "旧名", ValidTo: "2020-01-01T00:00:00Z"}}})
	must(t, e)
	_, e = d.s.db.Exec("INSERT INTO work_item VALUES('plot',1,'复核地块','跟进','',NULL,'blocked','high','2026-11-03T10:00:00Z','2026-11-04T10:00:00Z',0)")
	must(t, e)
	w := Ref{"work_item", "plot", 1}
	link := func(reverse bool) {
		t.Helper()
		l := LinkDraft{p.Ref, w, "related"}
		if reverse {
			l.Source, l.Target = l.Target, l.Source
		}
		_, err := d.s.LinkObjects(l)
		must(t, err)
	}
	grant := func(work bool) {
		t.Helper()
		c, err := d.AccessCatalog()
		must(t, err)
		c.Draft.Bindings = nil
		for _, r := range []Ref{p.Ref, w} {
			if r == w && !work {
				continue
			}
			ids := []string{}
			if r == p.Ref {
				ids = append(ids, d.person)
			}
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: access.Ref{Kind: r.Kind, ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{c.Channel}, Override: &ids})
		}
		v, err := d.PreviewAccess(c.Draft)
		must(t, err)
		must(t, d.ConfirmAccess(v.Token))
	}
	search := func(term string, omit []access.Ref, n int, gap bool) ChatHit {
		t.Helper()
		page, err := d.SearchChat(ChatQuery{Query: term, Kinds: []string{"project_link"}, Excluded: omit})
		must(t, err)
		if page.Incomplete != gap || len(page.Hits) != n {
			t.Errorf("search %s expected %d gap=%t got %+v", term, n, gap, page)
		}
		if len(page.Hits) == 0 {
			return ChatHit{}
		}
		h := page.Hits[0]
		if h.Ref.ID != w.ID || h.Ref.Revision != w.Revision || h.Anchor == nil || h.Anchor.ID != p.Ref.ID || h.Anchor.Revision != p.Ref.Revision {
			t.Fatal(h)
		}
		return h
	}
	plan := func(task, kind string, omit []access.Ref, want, gap bool) {
		t.Helper()
		q := d.plan(task, "育苗有哪些事项").Request
		q.Token, q.Excluded = "", omit
		lookupFixture(t, d.s, &q, modelLookup{Scope: "project", Query: "育苗", Kinds: []string{kind}})
		v, err := d.PlanChat(q)
		must(t, err)
		title := access.Ref{Kind: "work_field", ID: w.ID, Revision: w.Revision, Part: "title"}
		count := 2 // current project name and one matched alias
		if want {
			count++
		}
		if v.Incomplete != gap || v.page.Gap != gap || slices.Contains(v.Request.Sources, title) != want ||
			!slices.Contains(v.Request.Sources, nameRef(p.Ref)) || len(v.Request.Sources) != count || len(v.Parts) != count {
			t.Errorf("%s sources=%v parts=%v incomplete=%t", task, v.Request.Sources, v.Parts, v.Incomplete)
		}
		if gap || task == "relinked" || task == "finalrevoked" {
			d.send(v)
		}
	}
	stale := func(task string, h ChatHit) {
		t.Helper()
		if _, err := d.OpenChatHit(h.Ref, h.Locator); err == nil {
			t.Error("opened stale locator")
		}
		search("育苗", nil, 0, true)
		search("种植试点", nil, 0, true)
		search("无关", nil, 0, false)
		search("旧名", nil, 0, false)
		for _, r := range []access.Ref{nameRef(p.Ref), {Kind: "work_field", ID: w.ID, Revision: w.Revision, Part: "title"}, {Kind: "work_item", ID: w.ID, Revision: w.Revision}} {
			search("育苗", []access.Ref{r}, 0, false)
		}
		plan(task, "work", nil, false, true)
		plan(task+"omit", "work", []access.Ref{{Kind: "work_item", ID: w.ID, Revision: w.Revision}}, false, false)
		plan(task+"narrow", "meetings", nil, false, false)
	}
	link(false)
	grant(true)
	first := search("种植试点", nil, 1, false)
	if h := search("育苗", nil, 1, false); h.Locator != first.Locator {
		t.Error("different alias locator")
	}
	search("旧名", nil, 0, false)
	original, err := d.OpenChatHit(first.Ref, first.Locator)
	must(t, err)
	if original.Body != "复核地块" {
		t.Fatal(original)
	}
	plan("initial", "work", nil, true, false)
	_, e = d.s.db.Exec("UPDATE work_item SET revision=2,title='复核新地块' WHERE id='plot'")
	must(t, e)
	w.Revision++
	grant(true)
	stale("workchanged", first)
	q := d.plan("audience", "育苗有哪些事项").Request
	q.Token, q.Audience = "", []string{d.person}
	a, e := d.PlanChat(q)
	must(t, e)
	restricted := d.nextLookup(t, a, "limited", `{"purpose":"selected","scope":"project","query":"育苗","kinds":["work"]}`)
	if restricted.Incomplete || len(restricted.Request.Sources) != 2 || !slices.Contains(restricted.Request.Sources, nameRef(p.Ref)) {
		t.Fatal(restricted)
	}
	grant(false)
	plan("revoked", "work", nil, false, false)
	grant(true)
	link(false)
	second := search("育苗", nil, 1, false)
	plan("relinked", "work", nil, true, false)
	link(true)
	search("育苗", nil, 1, false)
	p.Bio = "第二版"
	p, e = d.s.SaveEntity(p.EntityDraft)
	must(t, e)
	grant(true)
	stale("projectchanged", second)
	link(true)
	search("育苗", nil, 1, false)
	plan("reverse", "work", nil, true, false)
	// One direction pins only the latest project, the other only the
	// latest work item. They must never combine into a verified link.
	_, e = d.s.db.Exec("UPDATE object_link SET source_revision=1 WHERE source_kind='work_item' AND source_id='plot'")
	must(t, e)
	search("育苗", nil, 0, true)
	plan("splitversions", "work", nil, false, true)
	link(true)
	grant(false)
	plan("finalrevoked", "work", nil, false, false)
	// Revoking model processing leaves owner search available.
	search("育苗", nil, 1, false)
}
