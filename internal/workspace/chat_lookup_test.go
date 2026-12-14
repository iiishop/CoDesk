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
