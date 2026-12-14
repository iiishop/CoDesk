package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

const interview = "我在 12 月初和迦智的 CTO 孙逸超完成了一场面试，岗位为 CTO 助理"
const proposal = `{"item":{"items":[
{"id":"org","kind":"entity","title":"迦智","profile":{"kind":"organization"}},
{"id":"person","kind":"entity","title":"孙逸超","profile":{"kind":"person","affiliations":[{"organizationId":"@org","title":"CTO","isCurrent":true}]}},
{"id":"original","kind":"exchange","title":"面试交流","participants":["@person","@org"]},
{"id":"role","kind":"claim","title":"职位","subjectId":"@person","predicate":"position","value":"CTO","layer":"fact"},
{"id":"job","kind":"claim","title":"面试岗位","subjectId":"@person","predicate":"interview","value":"CTO 助理","layer":"fact"}
]}}`

func TestCaptureTool(t *testing.T) {
	s := testWorkspace(t)
	c := conversation{s: s, types: map[string]bool{}, entries: map[string]EntryRow{}, folders: map[string]bool{}, sources: map[string]Citation{}}
	p, e := c.prompt(ChatRequest{Question: interview})
	must(t, e)
	if strings.Contains(p.Input, "page") || strings.Contains(p.Input, "references") {
		t.Fatal(p.Input)
	}
	stage := func(raw string) error {
		_, err := c.tool(t.Context(), "codesk_stage", json.RawMessage(raw))
		return err
	}
	if len(c.items) != 0 {
		t.Fatal("premature stage")
	}
	_, e = c.tool(t.Context(), "codesk_search", json.RawMessage(`{"query":"迦智"}`))
	must(t, e)
	if stage(strings.Replace(proposal, `"title":"CTO"`, `"title":"CTO 助理"`, 1)) == nil {
		t.Fatal("interview is not employment")
	}
	must(t, stage(proposal))
	if len(c.items) != 5 {
		t.Fatal(c.items)
	}
}
func checkInterview(t *testing.T, s *Service, b Batch, original string) {
	rows, e := s.BatchesByTask(b.Task)
	must(t, e)
	if len(rows) != 1 || rows[0].ID != b.ID {
		t.Fatal(rows)
	}
	review := func(action string) Batch {
		out, e := s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: b.ID + action, Action: action})
		must(t, e)
		return out
	}
	b = review("apply")
	if b.State != "applied" {
		t.Fatal(b.State)
	}
	people, e := s.ListEntities("person")
	must(t, e)
	if len(people) != 1 || len(people[0].Affiliations) != 1 || people[0].Affiliations[0].Title != "CTO" {
		t.Fatal(people)
	}
	exchanges, e := s.ListExchanges(people[0].Ref.ID)
	must(t, e)
	if len(exchanges) != 1 || exchanges[0].Body != original {
		t.Fatal(exchanges)
	}
	claims, e := s.ClaimTimeline(ClaimQuery{EntityID: people[0].Ref.ID})
	must(t, e)
	if len(claims) != 2 {
		t.Fatal(claims)
	}
	for _, cl := range claims {
		if len(cl.EvidenceRefs) != 2 {
			t.Fatal(cl)
		}
		for _, ref := range cl.EvidenceRefs {
			ev, e := s.GetEvidence(ref.ID)
			must(t, e)
			if ev.Quote != original {
				t.Fatal(ev)
			}
		}
	}
	b = review("revert")
	if b.State != "reverted" {
		t.Fatal(b)
	}
	hits, e := s.Search("孙逸超")
	must(t, e)
	if len(hits) != 0 {
		t.Fatal(hits)
	}
}

func captureBatch(t *testing.T, s *Service, text, raw string) Batch {
	t.Helper()
	c := conversation{s: s, types: map[string]bool{}, entries: map[string]EntryRow{}, folders: map[string]bool{}, sources: map[string]Citation{}}
	_, e := c.prompt(ChatRequest{Question: text})
	must(t, e)
	_, e = c.tool(t.Context(), "codesk_search", json.RawMessage(`{"query":"迦智"}`))
	must(t, e)
	if raw != "" {
		_, e = c.tool(t.Context(), "codesk_stage", json.RawMessage(raw))
	}
	must(t, e)
	if len(c.items) == 0 {
		return Batch{}
	}
	must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, rand.Text()) }))
	return *c.result.Batch
}
func reviewCapture(t *testing.T, s *Service, b Batch, action string) Batch {
	t.Helper()
	q := Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: rand.Text(), Action: action}
	out, e := s.ReviewBatch(q)
	must(t, e)
	again, e := s.ReviewBatch(q)
	must(t, e)
	if !reflect.DeepEqual(out, again) {
		t.Fatal("receipt drift")
	}
	return out
}
func TestCaptureIntent(t *testing.T) {
	s := testWorkspace(t)
	for _, q := range []string{"孙逸超是谁？", "帮我查迦智", "你好", "面试要怎么准备"} {
		if b := captureBatch(t, s, q, ""); b.ID != "" {
			t.Fatal(q)
		}
	}
	for _, q := range []string{"存成文档：" + interview, "# 纪要\n## 主题\n" + interview, strings.Repeat("长篇", 200) + "\n" + interview} {
		b := captureBatch(t, s, q, strings.Replace(proposal, `"exchange"`, `"document"`, 1))
		if b.Items[2].Kind != "document" || b.Items[2].Source.QuoteHash != sum([]byte(q)) {
			t.Fatal(q)
		}
		b = reviewCapture(t, s, b, "reject")
		if b.State != "rejected" {
			t.Fatal(b)
		}
	}
}
func TestCaptureSwitchAndReuse(t *testing.T) {
	s := testWorkspace(t)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "迦智科技", Aliases: []Alias{{Text: "迦智"}}})
	must(t, e)
	person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "孙逸超", Bio: "原简介", Tags: []string{"保留"}})
	must(t, e)
	_, e = s.SaveDocument(DocumentDraft{Title: "迦智旧档", Markdown: "过往交流"})
	must(t, e)
	b := captureBatch(t, s, interview, proposal)
	if b.Items[0].Target != org.Ref.ID || b.Items[1].Target != person.Ref.ID || !strings.Contains(b.Items[2].Reason, "迦智旧档") {
		t.Fatal(b)
	}
	for _, kind := range []string{"document", "exchange", "document"} {
		b, e = s.EditBatch(BatchEdit{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Item: "original", Title: "面试", Body: "整理稿", Carrier: kind, Operation: rand.Text()})
		must(t, e)
		if b.Items[2].Kind != kind || b.Items[2].Source.Body != interview {
			t.Fatal(b)
		}
	}
	b = reviewCapture(t, s, b, "apply")
	if b.State != "applied" || b.Applied["person"].ID != person.Ref.ID {
		t.Fatal(b.State)
	}
	d, e := s.GetDocument(b.Applied["original"].ID, 0)
	must(t, e)
	if d.Markdown != "整理稿" {
		t.Fatal(d)
	}
	links, e := s.ListLinks("document", d.Ref.ID)
	must(t, e)
	if len(links) != 4 {
		t.Fatal(links)
	}
	b = reviewCapture(t, s, b, "revert")
	if b.State != "reverted" {
		t.Fatal(b.State)
	}
	people, e := s.ListEntities("person")
	must(t, e)
	if len(people) != 1 {
		t.Fatal(people)
	}
	person.Ref.Revision += 2
	if !reflect.DeepEqual(person, people[0]) {
		t.Fatal(people, person)
	}
}
func TestCaptureAtomicFailure(t *testing.T) {
	s := testWorkspace(t)
	b := captureBatch(t, s, interview, proposal)
	_, e := s.db.Exec("CREATE TRIGGER fail_capture BEFORE INSERT ON claim WHEN NEW.predicate='interview' BEGIN SELECT RAISE(ABORT,'late failure'); END")
	must(t, e)
	q := Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: rand.Text(), Action: "apply"}
	if _, e = s.ReviewBatch(q); e == nil || !strings.Contains(e.Error(), "late failure") {
		t.Fatal(e)
	}
	for _, table := range []string{"entity", "exchange", "claim", "business_pair", "business_fts", "change_set", "object_version", "command_receipt"} {
		var n int
		must(t, s.db.QueryRow("SELECT count(*) FROM "+table).Scan(&n))
		if n != 0 {
			t.Fatal(table, n)
		}
	}
	_, e = s.db.Exec("DROP TRIGGER fail_capture")
	must(t, e)
	b, e = s.ReviewBatch(q)
	must(t, e)
	if b.State != "applied" {
		t.Fatal(b.State)
	}
	_, e = s.db.Exec("CREATE TRIGGER fail_undo BEFORE UPDATE OF deleted ON entity BEGIN SELECT RAISE(ABORT,'late undo'); END")
	must(t, e)
	if _, e = s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: rand.Text(), Action: "revert"}); e == nil || !strings.Contains(e.Error(), "late undo") {
		t.Fatal(e)
	}
	claims, e := s.ClaimTimeline(ClaimQuery{})
	must(t, e)
	if len(claims) != 2 {
		t.Fatal(claims)
	}
	_, e = s.db.Exec("DROP TRIGGER fail_undo")
	must(t, e)
	b = reviewCapture(t, s, b, "revert")
	if b.State != "reverted" {
		t.Fatal(b.State)
	}
}
func TestCaptureProtectLaterWork(t *testing.T) {
	for _, mode := range []string{"entity", "exchange", "reference"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			b := reviewCapture(t, s, captureBatch(t, s, interview, proposal), "apply")
			p := b.Applied["person"]
			var later Ref
			switch mode {
			case "entity":
				_, e := s.SaveEntity(EntityDraft{Ref: p, Name: "孙逸超", Kind: "person", Bio: "人工编辑"})
				must(t, e)
			case "exchange":
				_, e := s.SaveExchange(ExchangeDraft{Ref: b.Applied["original"], Title: "人工编辑", Participants: []string{p.ID}})
				must(t, e)
			case "reference":
				next, e := s.SaveExchange(ExchangeDraft{Title: "后续", Participants: []string{p.ID}})
				must(t, e)
				later = next.Ref
			}
			b = reviewCapture(t, s, b, "revert")
			if mode == "reference" {
				raw, e := json.Marshal(b)
				must(t, e)
				if b.State != "applied" || b.Compensation != "" || !strings.Contains(string(raw), later.ID) {
					t.Fatal("reference-only rollback must identify the owner without a draft")
				}
				_, e = s.ResolveEntity(p.ID)
				must(t, e)
				return
			}
			if b.State != "applied" || b.Compensation == "" {
				t.Fatal(b.State)
			}
			preview, e := s.ShowBatch(b.Compensation)
			must(t, e)
			if !strings.Contains(preview.Restores[map[string]string{"entity": "person", "exchange": "original"}[mode]].Current, "人工编辑") {
				t.Fatal(preview.Restores)
			}
			live, e := s.ShowBatch(b.ID)
			must(t, e)
			if live.State != "applied" || live.Compensation != b.Compensation {
				t.Fatal("lost compensation on refresh")
			}
			_, e = s.ResolveEntity(p.ID)
			must(t, e)
		})
	}
}
func TestCaptureClaimConflict(t *testing.T) {
	for _, choice := range []string{"keep_existing", "use_new", "keep_both"} {
		s := testWorkspace(t)
		first := reviewCapture(t, s, captureBatch(t, s, interview, proposal), "apply")
		b := captureBatch(t, s, "孙逸超在迦智改任总经理", strings.ReplaceAll(proposal, "CTO", "总经理"))
		if b.Items[3].PriorClaim == nil {
			t.Fatal("missing conflict")
		}
		q := Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: rand.Text(), Action: "apply"}
		if _, e := s.ReviewBatch(q); e == nil {
			t.Fatal("missing decision")
		}
		q.Resolutions = map[string]string{"role": choice}
		b, e := s.ReviewBatch(q)
		must(t, e)
		if b.State != "applied" {
			t.Fatal(b.State)
		}
		rows, e := s.ClaimTimeline(ClaimQuery{Predicate: "position"})
		must(t, e)
		if choice == "keep_both" && len(rows) != 2 || choice != "keep_both" && len(rows) != 1 || choice == "use_new" && rows[0].Value != "总经理" {
			t.Fatal(choice, rows)
		}
		b = reviewCapture(t, s, b, "revert")
		if b.State != "reverted" {
			t.Fatal(b.State)
		}
		rows, e = s.ClaimTimeline(ClaimQuery{Predicate: "position"})
		must(t, e)
		if len(rows) != 1 || rows[0].Ref.ID != first.Applied["role"].ID {
			t.Fatal(rows)
		}
	}
}

func TestCaptureKnowledgeAndCommitment(t *testing.T) {
	s := testWorkspace(t)
	const q = "迦智研发部的王强承诺周五给李梅发送计划"
	const raw = `{"item":{"promises":{"c":{"from":"王强","to":"李梅"}},"items":[
 {"id":"o","kind":"entity","title":"迦智","profile":{"kind":"organization"}},
 {"id":"t","kind":"entity","title":"研发部","profile":{"kind":"team","organizationId":"@o"}},
 {"id":"a","kind":"entity","title":"王强","profile":{"kind":"person","contacts":[{"kind":"phone","value":"123"}],"attributes":[{"key":"语言","value":"中文"}],"affiliations":[{"organizationId":"@o","departmentId":"@t","title":"工程师"},{"organizationId":"@o","title":"主管"}]}},
 {"id":"b","kind":"entity","title":"李梅","profile":{"kind":"person"}},
 {"id":"original","kind":"exchange","title":"周五计划","participants":["@a","@b"]},
 {"id":"c","kind":"commitment","title":"计划","body":"周五给李梅发送计划","promisorId":"@a","promiseeId":"@b"},
 {"id":"k","kind":"knowledge_type","title":"进度节点","body":"计划","fields":[{"key":"目标","kind":"text","required":true}]},
 {"id":"r","kind":"knowledge_record","title":"交付节点","type":"@k","values":{"目标":{"text":"发送计划","layer":"fact"}}}
 ]}}`
	b := captureBatch(t, s, q, raw)
	src := b.Items[4].Source
	detail, e := s.ShowBatch(b.ID)
	must(t, e)
	if detail.Citations[src.ID].Body != q {
		t.Fatal(detail.Citations)
	}
	b = reviewCapture(t, s, b, "apply")
	if b.State != "applied" {
		t.Fatal(b.State)
	}
	a, e := s.ResolveEntity(b.Applied["a"].ID)
	must(t, e)
	if len(a.Affiliations) != 2 || a.Affiliations[0].DepartmentName != "研发部" || len(a.Contacts) != 1 || len(a.Attributes) != 1 {
		t.Fatal(a)
	}
	cm, e := s.GetCommitment(b.Applied["c"].ID)
	must(t, e)
	ev, e := s.GetEvidence(cm.EvidenceID)
	must(t, e)
	if ev.Quote != q || cm.ExchangeID != b.Applied["original"].ID {
		t.Fatal(cm, ev)
	}
	source, e := s.Source(src.ID)
	must(t, e)
	if source != *src {
		t.Fatal(source)
	}
	b = reviewCapture(t, s, b, "revert")
	if b.State != "reverted" {
		t.Fatal(b.State)
	}
	for _, table := range []string{"business_fts", "business_pair", "record_fts", "index_job", "object_link", "search_projection"} {
		var n int
		must(t, s.db.QueryRow("SELECT count(*) FROM "+table).Scan(&n))
		if n != 0 {
			t.Fatal(table, n)
		}
	}
}
func TestCaptureLateAlias(t *testing.T) {
	s := testWorkspace(t)
	b := captureBatch(t, s, interview, proposal)
	_, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "孙先生", Aliases: []Alias{{Text: "孙逸超"}}})
	must(t, e)
	b = reviewCapture(t, s, b, "apply")
	if b.State != "conflicted" {
		t.Fatal(b.State)
	}
	all, e := s.ListEntities("")
	must(t, e)
	if len(all) != 1 || all[0].Name != "孙先生" {
		t.Fatal(all)
	}
}
func TestCaptureDirectIDs(t *testing.T) {
	s := testWorkspace(t)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "迦智"})
	must(t, e)
	raw := strings.ReplaceAll(proposal, "@org", org.Ref.ID)
	b := captureBatch(t, s, interview, raw)
	b = reviewCapture(t, s, b, "apply")
	if b.State != "applied" {
		t.Fatal(b.State)
	}
}

func TestCaptureSkip(t *testing.T) {
	s := testWorkspace(t)
	b := captureBatch(t, s, interview, proposal)
	b, e := s.ReviewBatch(Review{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Operation: rand.Text(), Action: "apply", Skip: []string{"org"}})
	must(t, e)
	if len(b.Skipped) != 4 || len(b.Applied) != 1 || b.Applied["original"].Kind != "exchange" {
		t.Fatal(b.State, b.Skipped, b.Applied)
	}
}
func TestCaptureRejectUngroundedTool(t *testing.T) {
	s := testWorkspace(t)
	for _, raw := range []string{
		strings.Replace(proposal, "孙逸超", "张三", 1),
		strings.Replace(proposal, `"kind":"organization"`, `"kind":"organization","ref":{"id":"foreign"}`, 1),
		strings.Replace(proposal, "@person", "foreign", 1),
		strings.Replace(proposal, `"kind":"claim"`, `"kind":"commitment","body":"面试","promisorId":"@person","promiseeId":"@person"`, 1),
	} {
		c := conversation{s: s, question: interview, searches: []string{"迦智"}}
		if _, e := c.stageTool([]byte(raw)); e == nil || len(c.items) != 0 {
			t.Fatalf("bad proposal accepted %s", raw)
		}
	}
}

func TestCapturePrecisionAndSingleDecision(t *testing.T) {
	s := testWorkspace(t)
	b := captureBatch(t, s, interview, proposal)
	if b.Items[2].OccurredAt != "" {
		t.Error("message timestamp used as occurrence")
	}
	for _, kind := range []string{"document", "exchange"} {
		prev := b
		var err error
		b, err = s.EditBatch(BatchEdit{Operation: rand.Text(), ID: b.ID, Rev: b.Rev, Digest: b.Digest, Item: "original", Title: "面试", Body: b.Items[2].Body, Carrier: kind})
		must(t, err)
		if b.Digest == prev.Digest || b.Rev <= prev.Rev {
			t.Fatal("old approval still valid")
		}
		if _, err = s.ReviewBatch(Review{Operation: rand.Text(), ID: prev.ID, Rev: prev.Rev, Digest: prev.Digest, Action: "apply"}); err == nil {
			t.Fatal("stale approval")
		}
	}
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, e := s.ReviewBatch(Review{Operation: rand.Text(), ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: "apply"})
			results <- e
		}()
	}
	a, c := <-results, <-results
	if (a == nil) == (c == nil) {
		t.Fatal(a, c)
	}
	rows, e := s.ListExchanges("")
	must(t, e)
	if len(rows) != 1 || rows[0].OccurredAt != "" || !strings.Contains(rows[0].Body, "12 月初") {
		t.Fatal(rows)
	}
}

func TestCaptureReadonlyAndLink(t *testing.T) {
	s := testWorkspace(t)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "迦智"})
	must(t, e)
	b := reviewCapture(t, s, captureBatch(t, s, interview, proposal), "apply")
	if b.Applied["org"] != org.Ref {
		t.Error("identity reuse must not bump the profile revision")
	}
	doc, e := s.SaveDocument(DocumentDraft{Title: "后续引用"})
	must(t, e)
	_, e = s.LinkObjects(LinkDraft{Source: doc.Ref, Target: b.Applied["original"], Role: "related"})
	must(t, e)
	b = reviewCapture(t, s, b, "revert")
	if len(b.BlockedBy) != 1 || b.BlockedBy[0] != doc.Ref || b.Compensation != "" || b.State != "applied" {
		t.Fatal(b.BlockedBy, b.Compensation)
	}
	live, e := s.ShowBatch(b.ID)
	must(t, e)
	if !reflect.DeepEqual(live.BlockedBy, b.BlockedBy) {
		t.Fatal("lost reference on refresh")
	}
}

func TestCaptureEditedPosition(t *testing.T) {
	s := testWorkspace(t)
	b := captureBatch(t, s, interview, proposal)
	q := BatchEdit{ID: b.ID, Rev: b.Rev, Digest: b.Digest, Item: "role", Operation: rand.Text(), Title: "职位", Body: "首席技术官"}
	b, e := s.EditBatch(q)
	must(t, e)
	if b.Items[1].Profile.Affiliations[0].Title != q.Body {
		t.Fatal("profile and reviewed role disagree")
	}
	b = reviewCapture(t, s, b, "apply")
	e1, e := s.ResolveEntity(b.Applied["person"].ID)
	must(t, e)
	if len(e1.Affiliations) != 1 || e1.Affiliations[0].Title != q.Body {
		t.Fatal(e1)
	}
}
func TestCaptureNoFalsePromise(t *testing.T) {
	c := conversation{question: "王强没有承诺周五发给李梅", searches: []string{"王强"}}
	_, e := c.stageTool([]byte(`{"item":{"items":[
 {"id":"a","kind":"entity","title":"王强","profile":{"kind":"person"}},
 {"id":"b","kind":"entity","title":"李梅","profile":{"kind":"person"}},
 {"id":"x","kind":"exchange","title":"沟通","participants":["@a","@b"]},
 {"id":"p","kind":"commitment","title":"发送","body":"周五发给李梅","promisorId":"@a","promiseeId":"@b"}]}}`))
	if e == nil || len(c.items) != 0 {
		t.Fatal("negated promise staged")
	}
}

func prepareCompensation(t *testing.T, s *Service, mode string) (Batch, Review, Ref) {
	t.Helper()
	if mode == "reuse" {
		_, err := s.SaveEntity(EntityDraft{Kind: "person", Name: "孙逸超", Bio: "采纳前简介", Tags: []string{"保留"}})
		must(t, err)
	}
	b := captureBatch(t, s, interview, proposal)
	if mode == "document" {
		var err error
		b, err = s.EditBatch(BatchEdit{Operation: "switch", ID: b.ID, Rev: b.Rev, Digest: b.Digest, Item: "original", Title: "面试", Body: interview, Carrier: "document"})
		must(t, err)
	}
	b = reviewCapture(t, s, b, "apply")
	key := "original"
	var edited Ref
	switch mode {
	case "document":
		d, err := s.SaveDocument(DocumentDraft{Ref: b.Applied[key], Title: "人工改动", Markdown: interview})
		must(t, err)
		edited = d.Ref
	case "exchange":
		x, err := s.SaveExchange(ExchangeDraft{Ref: b.Applied[key], Title: "人工改动", Body: interview, Participants: []string{b.Applied["person"].ID}})
		must(t, err)
		edited = x.Ref
	case "person", "reuse":
		key = "person"
		p, err := s.ResolveEntity(b.Applied[key].ID)
		must(t, err)
		p.Bio = "人工改动"
		p, err = s.SaveEntity(p.EntityDraft)
		must(t, err)
		edited = p.Ref
	default:
		t.Fatal(mode)
	}
	b = reviewCapture(t, s, b, "revert")
	if b.State != "applied" || b.Compensation == "" || len(b.BlockedBy) != 0 {
		t.Fatal(b.State, b.Compensation, b.BlockedBy)
	}
	d, err := s.ShowBatch(b.Compensation)
	must(t, err)
	preview := d.Restores[key]
	if d.State != "draft" || !preview.Modified || preview.Stale || !strings.Contains(preview.Current, "人工改动") {
		t.Fatal(d.State, preview)
	}
	d, err = s.Stage("proposal submit", StageRequest{Task: d.Task, ID: d.ID, Rev: d.Rev, Operation: "submit-compensation"})
	must(t, err)
	if d.State != "pending" {
		t.Fatal(d.State)
	}
	return b, Review{ID: d.ID, Rev: d.Rev, Digest: d.Digest, Action: "apply", Operation: "confirm-compensation"}, edited
}

func compensationCount(t *testing.T, s *Service, want int, query string, args ...any) {
	t.Helper()
	var n int
	must(t, s.db.QueryRow(query, args...).Scan(&n))
	if n != want {
		t.Fatalf("%s: got %d, want %d", query, n, want)
	}
}

func TestCaptureCompensation(t *testing.T) {
	for _, mode := range []string{"exchange", "document", "person", "reuse"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			b, q, edited := prepareCompensation(t, s, mode)
			out, err := s.ReviewBatch(q)
			must(t, err)
			replay, err := s.ReviewBatch(q)
			must(t, err)
			originalJSON, err := json.Marshal(out)
			must(t, err)
			replayJSON, err := json.Marshal(replay)
			must(t, err)
			if string(originalJSON) != string(replayJSON) || out.State != "applied" {
				t.Fatal(out.State, replay.State)
			}
			q.Operation = "duplicate-confirmation"
			if _, err = s.ReviewBatch(q); !errors.Is(err, ErrConflict) {
				t.Fatal("duplicate approval", err)
			}
			orig, err := s.ShowBatch(b.ID)
			must(t, err)
			if orig.State != "reverted" {
				t.Fatal(orig.State)
			}
			compensationCount(t, s, 1, "SELECT count(*) FROM local_event WHERE subject_id=? AND outcome='reverted'", b.ID)
			compensationCount(t, s, 1, "SELECT count(*) FROM local_event WHERE subject_id=? AND outcome='applied'", out.ID)
			compensationCount(t, s, 1, "SELECT count(*) FROM object_version WHERE object=? AND rev=? AND actor='manual' AND instr(snapshot,'人工改动')>0", edited.ID, edited.Revision)
			compensationCount(t, s, 1, "SELECT count(*) FROM change_set WHERE object=? AND from_rev=? AND to_rev=? AND caused_by IS NOT NULL AND instr(inverse,'人工改动')>0", edited.ID, edited.Revision, edited.Revision+1)
			compensationCount(t, s, 0, "SELECT count(*) FROM object_link")
			compensationCount(t, s, 0, "SELECT count(*) FROM claim WHERE deleted=0")
			remaining := 0
			if mode == "reuse" {
				remaining = 1
				p, err := s.ResolveEntity(edited.ID)
				must(t, err)
				if p.Ref.Revision != edited.Revision+1 || p.Bio != "采纳前简介" || len(p.Affiliations) != 0 || !reflect.DeepEqual(p.Tags, []string{"保留"}) {
					t.Fatal(p)
				}
				hits, err := s.Search("采纳前简介")
				must(t, err)
				if len(hits) != 1 || hits[0].Ref != p.Ref {
					t.Fatal(hits)
				}
			}
			for _, table := range []string{"search_projection", "business_fts", "business_pair"} {
				compensationCount(t, s, remaining, "SELECT count(*) FROM "+table)
			}
			hits, err := s.Search("人工改动")
			must(t, err)
			if len(hits) != 0 {
				t.Fatal(hits)
			}
		})
	}
}

func TestCaptureCompensationRejected(t *testing.T) {
	for _, mode := range []string{"edited-again", "deleted", "reference", "late-failure"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			b, q, edited := prepareCompensation(t, s, "exchange")
			switch mode {
			case "edited-again":
				_, err := s.SaveExchange(ExchangeDraft{Ref: edited, Title: "二次改动", Participants: []string{b.Applied["person"].ID}})
				must(t, err)
			case "deleted":
				must(t, s.DeleteObject(edited))
			case "reference":
				_, err := s.SaveExchange(ExchangeDraft{Title: "后续交流", Participants: []string{b.Applied["person"].ID}})
				must(t, err)
			case "late-failure":
				_, err := s.db.Exec("CREATE TRIGGER stop_compensation BEFORE UPDATE OF deleted ON entity BEGIN SELECT RAISE(ABORT,'late compensation failure'); END")
				must(t, err)
			}
			snapshot := func() string {
				var state string
				must(t, s.db.QueryRow(`SELECT json_array(
 (SELECT json_group_array(json_array(kind,id,head_rev,deleted)) FROM object_ref),
 (SELECT json_group_array(json_array(id,title,body)) FROM business_fts),
 (SELECT count(*) FROM business_pair),(SELECT count(*) FROM object_link),
 (SELECT count(*) FROM change_set),(SELECT count(*) FROM local_event),
 (SELECT count(*) FROM event_trace),(SELECT count(*) FROM object_version),
 (SELECT count(*) FROM command_receipt),
 (SELECT json_group_array(json_array(id,state,rev)) FROM proposal_batch),
 (SELECT json_group_array(decision) FROM proposal_item))`).Scan(&state))
				return state
			}
			before := snapshot()
			_, err := s.ReviewBatch(q)
			if mode == "late-failure" {
				if err == nil || !strings.Contains(err.Error(), "late compensation failure") {
					t.Fatal(err)
				}
			} else if !errors.Is(err, ErrConflict) {
				t.Fatal("expected conflict", err)
			}
			if snapshot() != before {
				t.Fatal("partial compensation")
			}
			if mode == "late-failure" {
				_, err = s.db.Exec("DROP TRIGGER stop_compensation")
				must(t, err)
				result, err := s.ReviewBatch(q)
				must(t, err)
				if result.State != "applied" {
					t.Fatal(result.State)
				}
			}
		})
	}
}
