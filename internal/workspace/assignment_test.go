package workspace

import (
	"encoding/json"
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAssignmentContract(t *testing.T) {
	for typ, names := range map[reflect.Type][]string{
		reflect.TypeOf((*Agent)(nil)):   {"RecordAssignment", "SuggestAssignment"},
		reflect.TypeOf((*Service)(nil)): {"EditAssignment", "AssignmentDetails", "CheckAssignment", "ProposeChange", "RecheckAssignment", "QueryAssignments"},
	} {
		for _, name := range names {
			if _, ok := typ.MethodByName(name); !ok {
				t.Errorf("missing %s", name)
			}
		}
	}
}

const assignmentText = "CTO 让我周五前提交调研方案并向市场部汇报，李工协作，王工答应周三给我资料，技术总监验收。提交前先核对参数。另帮我安排周末和小林的约会，具体时间再定。"
const assignmentJSON = `{"intent":"assignment","rows":[
{"id":"main","kind":"work","title":"提交调研方案","quote":"周五前提交调研方案","due":"周五","deliverable":"调研方案","roles":[{"role":"assignor","name":"CTO"},{"role":"owner","name":"我"},{"role":"collaborator","name":"李工"},{"role":"reporter","name":"市场部"},{"role":"acceptor","name":"技术总监"}],"waits":[{"person":{"name":"王工"},"body":"资料","expected":"周三","quote":"王工答应周三给我资料","link":true}]},
{"id":"sub","kind":"child","parent":"main","title":"整理调研资料","quote":"资料"},
{"id":"check","kind":"check","parent":"main","title":"核对参数","quote":"核对参数"},
{"id":"report","kind":"child","parent":"main","title":"汇报","quote":"向市场部汇报","blockedBy":["sub"]},
{"id":"other","kind":"work","title":"约会","due":"周末","quote":"周末和小林的约会"}]}`

func assignmentAgent(t *testing.T, s *Service) (*Agent, chan string) {
	root := t.TempDir()
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, filepath.Join(root, "pi"))
	must(t, e)
	t.Cleanup(func() { bridge.Close() })
	a, e := NewAgent(s, root, func() *pi.Bridge { return bridge })
	must(t, e)
	requests := make(chan string, 100)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Model    string
			Stream   bool
			Messages []struct{ Content string }
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || q.Model != "fixture" || !q.Stream || len(q.Messages) != 2 || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("unexpected model request")
			w.WriteHeader(400)
			return
		}
		input := q.Messages[1].Content
		requests <- input
		result := input
		if strings.Contains(input, assignmentText) {
			result = assignmentJSON
		} else if strings.Contains(input, partialText) {
			result = `{"intent":"assignment","rows":[{"id":"reply","kind":"work","title":"资料","quote":"` + partialText + `","change":{"kind":"partial","value":"传感器参数","recipient":"王工","expected":"明天"}}]}`
		} else if strings.Contains(input, moveText) {
			result = `{"intent":"assignment","rows":[{"id":"move","kind":"work","title":"提交调研方案","quote":"CTO 改为下周五","change":{"kind":"due","value":"下周五"}},{"id":"fair","kind":"work","title":"准备展会材料","quote":"另准备展会材料"}]}`
		}
		raw, _ := json.Marshal(map[string]any{"id": "test", "object": "chat.completion.chunk", "model": "fixture", "created": 1, "choices": []any{map[string]any{"index": 0, "delta": map[string]string{"role": "assistant", "content": result}, "finish_reason": "stop"}}})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", raw)
	}))
	t.Cleanup(api.Close)
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL + "/v1", Model: "fixture", APIKey: "synthetic"})
	must(t, e)
	return a, requests
}

func grantAssignments(t *testing.T, a *Agent, refs []access.Ref) ReportRequest {
	c, e := a.AccessCatalog()
	must(t, e)
	c.Draft.Bindings = nil
	for _, r := range refs {
		people := []string{"p"}
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}, Override: &people})
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	return ReportRequest{Version: c.Draft.Version, Channel: c.Channel, Confirmed: true, Refs: refs}
}

func reviewAssignment(b Batch, action string) Review {
	return Review{Operation: b.ID + action + fmt.Sprint(b.Rev), ID: b.ID, Rev: b.Rev, Digest: b.Digest, Action: action}
}
func editAssignment(b Batch) AssignmentEdit {
	q := AssignmentEdit{OperationID: b.ID + fmt.Sprint(b.Rev), BatchID: b.ID, Rev: b.Rev, Digest: b.Digest}
	for _, i := range b.Items {
		q.Rows = append(q.Rows, *i.Assignment)
	}
	return q
}

func TestAssignmentPiRecovery(t *testing.T) {
	path := filepath.Join(t.TempDir(), store.Filename)
	db, e := store.Open(t.Context(), path)
	must(t, e)
	t.Cleanup(func() { db.Close() })
	s := New(t.Context(), db)
	_, e = db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','王工'),('q',1,'person','我'),('l1',1,'person','李工'),('l2',1,'person','李工');
 INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES('c',1,'p','q','资料','','agreed')`)
	must(t, e)
	a, requests := assignmentAgent(t, s)
	h, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "old", Sender: "user", Text: "HIDDEN"}))
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "m", Task: "task", Sender: "user", Text: assignmentText}))
	record := func() access.Ref {
		r, e := a.RecordAssignment(h.SessionID, "m", "2026-12-14T01:20:00Z", "Asia/Shanghai")
		must(t, e)
		return r
	}
	r := record()
	if record() != r {
		t.Fatal("unstable source")
	}
	req := grantAssignments(t, a, nil)
	req.Refs = []access.Ref{r}
	if _, e = a.SuggestAssignment(req); e == nil || len(requests) != 0 {
		t.Fatal("unauthorized suggestion")
	}
	req = grantAssignments(t, a, req.Refs)
	b, e := a.SuggestAssignment(req)
	must(t, e)
	if len(requests) != 1 || <-requests != `["`+assignmentText+`"]` || len(b.Items) != 5 || b.AssignmentSource.Body != assignmentText {
		t.Fatal("source mismatch", b)
	}
	q := editAssignment(b)
	main := q.Rows[0]
	if main.Due != "2026-12-18" || main.Waits[0].Expected != "2026-12-16" || main.Waits[0].Promise == nil || main.Waits[0].Link || q.Rows[4].Due != "" || len(main.Roles[2].Candidates) != 2 || main.Roles[2].Entity != nil {
		t.Fatal(main)
	}
	q.Rows[2].Parent = "sub"
	q.Rows[3].Kind = "work"
	q.Rows[3].Parent = ""
	q.Rows[4].Selected = false
	main.Roles[2].Entity = &main.Roles[2].Candidates[1]
	main.Waits[0].Link = true
	edited, e := s.EditAssignment(q)
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("stale apply")
	}
	must(t, db.Close())
	db, e = store.Open(t.Context(), path)
	must(t, e)
	s = New(t.Context(), db)
	chat, e := s.BatchesByTask("task")
	must(t, e)
	inbox, e := s.ListBatches("pending", 0)
	must(t, e)
	if len(chat) != 1 || !reflect.DeepEqual(chat, inbox) {
		t.Fatal(chat, inbox)
	}
	b, e = s.ShowBatch(chat[0].ID)
	must(t, e)
	if b.Digest != edited.Digest || b.Items[4].Assignment.Selected || b.Items[2].Assignment.Parent != "sub" || !b.Items[0].Assignment.Waits[0].Link {
		t.Fatal("lost edits")
	}
	apply := reviewAssignment(b, "apply")
	_, e = db.Exec("CREATE TRIGGER fail_apply BEFORE INSERT ON blocked_by BEGIN SELECT RAISE(ABORT,'fault'); END")
	must(t, e)
	if _, e = s.ReviewBatch(apply); e == nil {
		t.Fatal("ignored write fault")
	}
	countWork(t, db, 0)
	_, e = db.Exec("DROP TRIGGER fail_apply")
	must(t, e)
	applied, e := s.ReviewBatch(apply)
	must(t, e)
	replay, e := s.ReviewBatch(apply)
	must(t, e)
	if applied.State != "applied" || !reflect.DeepEqual(applied, replay) || len(applied.Skipped) != 1 {
		t.Fatal("receipt")
	}
	countWork(t, db, 3)
	details, e := s.AssignmentDetails()
	must(t, e)
	if len(details) != 4 || details[2].Work != details[1].Work || details[0].Row.Roles[2].Entity.ID != "l2" {
		t.Fatal(details)
	}
	var edges int
	must(t, db.QueryRow("SELECT count(*) FROM blocked_by WHERE item=? AND blocker=?", details[3].Work.ID, details[1].Work.ID).Scan(&edges))
	if edges != 1 {
		t.Fatal("dependency lost")
	}
	links, e := s.ListLinks("work_item", details[0].Work.ID)
	must(t, e)
	if len(links) != 1 || links[0].Target.ID != "c" {
		t.Fatal(links)
	}
	a, e = NewAgent(s, a.config.Root, a.bridge)
	must(t, e)
	verifyAssignmentPermissions(t, a, requests, r)
	must(t, s.CheckAssignment(details[2].Work, "check", true))
	if s.CheckAssignment(details[2].Work, "check", false) == nil {
		t.Fatal("stale check")
	}
	undo, e := s.ReviewBatch(reviewAssignment(applied, "revert"))
	must(t, e)
	if undo.Compensation == "" {
		t.Fatal("unprotected edit")
	}
	restore, e := s.ShowBatch(undo.Compensation)
	must(t, e)
	if len(restore.Restores) == 0 {
		t.Fatal("missing preview")
	}
	countWork(t, db, 3)
	restore, e = s.Stage("proposal submit", StageRequest{ID: restore.ID, Task: restore.Task, Rev: restore.Rev, Operation: "submit-restore"})
	must(t, e)
	_, e = s.ReviewBatch(reviewAssignment(restore, "apply"))
	must(t, e)
	countWork(t, db, 0)
}
func countWork(t *testing.T, db *store.DB, want int) {
	t.Helper()
	var n int
	must(t, db.QueryRow("SELECT count(*) FROM work_item WHERE deleted=0").Scan(&n))
	if n != want {
		t.Fatal(n, want)
	}
}
func verifyAssignmentPermissions(t *testing.T, a *Agent, requests chan string, source access.Ref) {
	t.Helper()

	c, e := a.AccessCatalog()
	must(t, e)
	kinds := map[string]int{}
	var refs, all []access.Ref
	for _, item := range c.Items {
		r := item.Ref
		if strings.HasPrefix(r.Kind, "work_") && item.Selectable {
			refs = append(refs, r)
			kinds[r.Kind]++
		}
		all = append(all, r)
	}
	for _, kind := range []string{"work_role", "work_wait", "work_due", "work_deliverable", "work_check", "work_dependency", "work_parent", "work_evidence", "work_field"} {
		if kinds[kind] == 0 {
			t.Fatal("missing", kind)
		}
	}
	denied := func(req ReportRequest) {
		for _, r := range refs {
			req.Refs = []access.Ref{r}
			for _, aud := range [][]string{nil, {"p"}} {
				req.Audience = aud
				if _, e := a.GenerateReport(req); e == nil || len(requests) != 0 {
					t.Fatal("unauthorized transfer", r)
				}
			}
		}
	}
	denied(ReportRequest{Version: c.Draft.Version, Channel: c.Channel, Confirmed: true})
	req := grantAssignments(t, a, all)
	req.Audience = []string{"p"}
	req.Refs = refs
	out, e := a.GenerateReport(req)
	must(t, e)
	if len(out.Sources) != len(refs) || len(requests) != 1 || !strings.Contains(<-requests, "核对参数") {
		t.Fatal("missing authorized fragments", out.Sources)
	}
	// Revoke just the original while leaving every work and entity grant in place.
	withoutSource := slices.DeleteFunc(slices.Clone(all), func(r access.Ref) bool { return r == source })
	denied(grantAssignments(t, a, withoutSource))
	if _, e := a.ViewReport(out.Token); e == nil {
		t.Fatal("source revocation left report readable")
	}
	req = grantAssignments(t, a, nil)
	denied(req)
	req.Refs = []access.Ref{source}
	if _, e = a.SuggestAssignment(req); e == nil {
		t.Fatal("revoked source")
	}
	if _, e = a.Chat(ChatRequest{}); e == nil {
		t.Fatal("legacy chat")
	}
	if _, e = a.Generate(1, "assignment"); e == nil || len(requests) != 0 {
		t.Fatal("legacy generate")
	}
}

func localAssignment(t *testing.T, s *Service, task, text string, rows []AssignmentRow) Batch {
	t.Helper()
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: task, Task: task, Sender: "user", Text: text}))
	r, e := a.RecordAssignment(h.SessionID, task, "2026-12-13T16:01:00Z", "Asia/Shanghai")
	must(t, e)
	b, e := s.stageAssignment(r.ID, rows)
	must(t, e)
	return b
}

func TestAssignmentDatesIntent(t *testing.T) {
	for body, intent := range map[string]string{"请交方案": "assignment", "要不要交方案": "question", "建议交方案": "suggestion", "假如交方案": "hypothesis", "讨论过提交方案": "discussion", "王工答应周三给我资料": "promise", "请问王工答应了吗？": "question", "请不要交方案": "discussion"} {
		s := testWorkspace(t)
		a, e := NewAgent(s, t.TempDir(), nil)
		must(t, e)
		h, e := a.GetChatHistory()
		must(t, e)
		must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "test", Task: "test", Sender: "user", Text: body}))
		r, e := a.RecordAssignment(h.SessionID, "test", "2026-12-13T16:01:00Z", "Asia/Shanghai")
		must(t, e)
		b, e := s.stageAssignmentIntent(r.ID, intent, []AssignmentRow{{ID: "a", Kind: "work", Title: "方案", Quote: body}})
		must(t, e)
		if b.AssignmentSource.Intent != intent || b.Items[0].Assignment.Selected != (intent == "assignment") {
			t.Fatal(b)
		}
	}
	at := time.Date(2026, 12, 20, 22, 30, 0, 0, time.UTC)
	for text, day := range map[string]string{"周三": "2026-12-23", "下周一": "2026-12-21", "明天": "2026-12-21", "周末": "", "": "", "周三或周五": "", "2026-02-30": "", "2027-01-01": "2027-01-01"} {
		if got := assignmentDay(at, text, text, text); got != day {
			t.Errorf("%s: %s", text, got)
		}
	}
	if got := assignmentDay(at, "下周三", "下周三之前", "下周三之前"); got != "2026-12-23" {
		t.Error(got)
	}
	s := testWorkspace(t)
	b := localAssignment(t, s, "zone", "请下周三发资料", []AssignmentRow{{ID: "a", Title: "发资料", Kind: "work", Quote: "下周三发资料", Due: "下周三"}})
	if got := b.Items[0].Assignment.Due; got != "2026-12-23" {
		t.Errorf("lost local week modifier: %s", got)
	}
}

func TestAssignmentGraphRejectAndReplay(t *testing.T) {
	s := testWorkspace(t)
	b := localAssignment(t, s, "graph", "请提交资料", []AssignmentRow{{ID: "a", Title: "提交", Kind: "work", Quote: "提交"}, {ID: "b", Title: "资料", Kind: "child", Parent: "a", Quote: "资料"}})
	for n, mutate := range []func([]AssignmentRow){
		func(r []AssignmentRow) { r[1].Parent = "b" },
		func(r []AssignmentRow) { r[1].Parent = "unknown" },
		func(r []AssignmentRow) { r[0].BlockedBy = []string{"b"} },
		func(r []AssignmentRow) { r[1].BlockedBy = []string{"unknown"} },
		func(r []AssignmentRow) { r[0].Selected = false },
		func(r []AssignmentRow) { r[1].Quote = "伪造" },
		func(r []AssignmentRow) { r[0].Due = "2026-02-29" },
		func(r []AssignmentRow) { r[0].Title = " " },
		func(r []AssignmentRow) { r[0].Kind = "check"; r[0].Parent = "b" },
		func(r []AssignmentRow) { r[1].ID = "a" },
	} {
		q := editAssignment(b)
		mutate(q.Rows)
		if _, e := s.EditAssignment(q); e == nil {
			t.Fatalf("accepted invalid edit %d", n)
		}
	}
	q := editAssignment(b)
	q.Rows[1].Selected = false
	q.Rows[0].Selected = false
	empty, e := s.EditAssignment(q)
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(empty, "apply")); e == nil {
		t.Fatal("empty apply")
	}
	rejected, e := s.ReviewBatch(reviewAssignment(empty, "reject"))
	must(t, e)
	if rejected.State != "rejected" {
		t.Fatal(rejected.State)
	}
	countWork(t, s.db, 0)
}

func TestAssignmentSimilarAndManualProtection(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO work_item VALUES('old',1,'调研方案','','',NULL,'todo','none','','',0)")
	must(t, e)
	b := localAssignment(t, s, "similar", "请提交调研方案", []AssignmentRow{{ID: "a", Title: "提交调研方案", Kind: "work", Quote: "提交调研方案", Distinct: true}})
	if len(b.Items[0].Assignment.Matches) != 1 || b.Items[0].Assignment.Distinct {
		t.Fatal("missing match")
	}
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("duplicated")
	}
	q := editAssignment(b)
	q.Rows[0].Distinct = true
	b, e = s.EditAssignment(q)
	must(t, e)
	_, e = s.db.Exec("UPDATE work_item SET revision=2 WHERE id='old'")
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("stale disambiguation")
	}
	b, e = s.EditAssignment(editAssignment(b))
	must(t, e)
	if b.Items[0].Assignment.Distinct {
		t.Fatal("kept stale choice")
	}
	q = editAssignment(b)
	q.Rows[0].Distinct = true
	b, e = s.EditAssignment(q)
	must(t, e)
	b, e = s.ReviewBatch(reviewAssignment(b, "apply"))
	must(t, e)
	id := b.Applied["a"].ID
	_, e = s.db.Exec("UPDATE work_item SET revision=2,title='手改' WHERE id=?", id)
	must(t, e)
	undo, e := s.ReviewBatch(reviewAssignment(b, "revert"))
	must(t, e)
	restore, e := s.ShowBatch(undo.Compensation)
	must(t, e)
	if !strings.Contains(restore.Restores["a"].Current, "手改") {
		t.Fatal(restore.Restores)
	}
	restore, e = s.Stage("proposal submit", StageRequest{ID: restore.ID, Task: restore.Task, Rev: restore.Rev, Operation: "resubmit"})
	must(t, e)
	_, e = s.db.Exec("UPDATE work_item SET revision=3,title='再次改' WHERE id=?", id)
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(restore, "apply")); e == nil {
		t.Fatal("stale undo")
	}
	_, e = s.ReviewBatch(reviewAssignment(restore, "reject"))
	must(t, e)
	countWork(t, s.db, 2)
}

func TestAssignmentSixRoles(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES('p',1,'person','王工')")
	must(t, e)
	var rows []AssignmentRow
	roles := []string{"assignor", "owner", "collaborator", "waiting", "reporter", "acceptor"}
	for _, role := range roles {
		rows = append(rows, AssignmentRow{ID: role, Kind: "work", Title: role, Quote: "王工", Roles: []AssignmentRole{{Role: role, Name: "王工"}}})
	}
	b := localAssignment(t, s, "roles", "请王工提供资料", rows)
	applied, e := s.ReviewBatch(reviewAssignment(b, "apply"))
	must(t, e)
	a, requests := assignmentAgent(t, s)
	c, e := a.AccessCatalog()
	must(t, e)
	var all []access.Ref
	for _, item := range c.Items {
		all = append(all, item.Ref)
	}
	verify := func(req ReportRequest, allow bool) {
		t.Helper()
		for _, role := range roles {
			req.Refs = []access.Ref{{Kind: "work_role", ID: applied.Applied[role].ID, Revision: 1, Part: "0"}}
			req.Audience = []string{"p"}
			out, e := a.GenerateReport(req)
			if !allow {
				if e == nil || len(requests) != 0 {
					t.Fatal("role granted", role)
				}
				continue
			}
			must(t, e)
			if len(requests) != 1 || !strings.Contains(<-requests, role) || !strings.Contains(out.Body, "王工") {
				t.Fatal(role)
			}
		}
	}
	verify(grantAssignments(t, a, nil), false)
	// Allow model processing only. Each role still lacks recipient disclosure.
	c, e = a.AccessCatalog()
	must(t, e)
	for _, ref := range all {
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: ref, AI: "models", Models: []string{c.Channel}})
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	c, e = a.AccessCatalog()
	must(t, e)
	verify(ReportRequest{Version: c.Draft.Version, Channel: c.Channel, Confirmed: true}, false)
	req := grantAssignments(t, a, all)
	verify(req, true)
	revoked := grantAssignments(t, a, nil)
	verify(req, false)
	verify(revoked, false)
	reverted, e := s.ReviewBatch(reviewAssignment(applied, "revert"))
	must(t, e)
	if reverted.State != "reverted" {
		t.Fatal(reverted.State)
	}
	countWork(t, s.db, 0)
}

func TestAssignmentRequestIsNotAPromise(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES('p',1,'person','王工'),('q',1,'person','我');
 INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES('c',1,'p','q','资料','','agreed')`)
	must(t, e)
	for i, text := range []string{"请王工提供资料", "假如王工答应周三给我资料", "王工答应周三给我资料吗？", "王工答应周三给我资料，后来取消", "王工答应周三给我资料"} {
		b := localAssignment(t, s, fmt.Sprint(i), text, []AssignmentRow{{ID: "a", Title: "资料", Kind: "work", Quote: "资料", Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "资料", Expected: "周三", Quote: text, Promise: &Ref{"commitment", "c", 1}, Link: i == 4}}}})
		w := b.Items[0].Assignment.Waits[0]
		if w.Link || (w.Promise != nil) != (i == 4) {
			t.Fatal(i, w)
		}
		if i == 4 {
			q := editAssignment(b)
			q.Rows[0].Waits[0].Expected = "2026-12-17"
			q.Rows[0].Waits[0].Link = true
			changed, e := s.EditAssignment(q)
			must(t, e)
			if link := changed.Items[0].Assignment.Waits[0]; link.Link || link.Promise != nil {
				t.Fatal(link)
			}
		}
	}
}

func TestAssignmentStalePromiseAndParticipants(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES('p',1,'person','王工'),('q',1,'person','我');
 INSERT INTO commitment(id,revision,promisor_id,promisee_id,body,due_at,status) VALUES('c',1,'p','q','资料','','agreed')`)
	must(t, e)
	b := localAssignment(t, s, "stale", "请整理资料，王工答应周三给我资料", []AssignmentRow{{ID: "a", Title: "查看资料", Kind: "work", Quote: "资料", Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "资料", Expected: "周三", Quote: "王工答应周三给我资料", Link: true}}}})
	q := editAssignment(b)
	q.Rows[0].Waits[0].Link = true
	b, e = s.EditAssignment(q)
	must(t, e)
	if !b.Items[0].Assignment.Waits[0].Link {
		t.Fatal("not linked")
	}
	_, e = s.db.Exec("UPDATE commitment SET revision=2 WHERE id='c'")
	must(t, e)
	if _, e = s.ReviewBatch(reviewAssignment(b, "apply")); e == nil {
		t.Fatal("changed promise accepted")
	}
	countWork(t, s.db, 0)
}

func TestAssignmentUnrelatedRowsAndReferences(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO work_item VALUES('other',1,'原事项','','',NULL,'todo','none','','',0)")
	must(t, e)
	b := localAssignment(t, s, "separate", "请整理原事项并预约", []AssignmentRow{{ID: "a", Kind: "work", Title: "原事项", Quote: "原事项"}, {ID: "b", Kind: "work", Title: "预约", Quote: "预约"}})
	q := editAssignment(b)
	q.Rows[0].Selected = false
	q.Rows[0], q.Rows[1] = q.Rows[1], q.Rows[0]
	b, e = s.EditAssignment(q)
	must(t, e)
	if b.Items[0].ID != "b" {
		t.Fatal("order lost")
	}
	b, e = s.ReviewBatch(reviewAssignment(b, "apply"))
	must(t, e)
	countWork(t, s.db, 2)
	_, e = s.db.Exec("INSERT INTO blocked_by VALUES('other',?)", b.Applied["b"].ID)
	must(t, e)
	undo, e := s.ReviewBatch(reviewAssignment(b, "revert"))
	must(t, e)
	if len(undo.BlockedBy) != 1 || undo.BlockedBy[0].ID != "other" || undo.State != "applied" {
		t.Fatal("ignored live dependent", undo)
	}
	countWork(t, s.db, 2)
}

func TestAssignmentDateEvidence(t *testing.T) {
	for _, tc := range []struct{ body, quote, raw, want string }{
		{"周三交方案", "周三交方案", "周三", "2026-12-16"},
		{"下周三交方案", "下周三交方案", "下周三", "2026-12-23"},
		{"周三或周五交方案，具体日期待定", "周三或周五交方案，具体日期待定", "", ""},
		{"周三或周五交方案", "周五交方案", "", ""},
		{"周三或五交方案", "周三", "", ""},
		{"周三给资料及周五交方案", "周三给资料及周五交方案", "周五", "2026-12-18"},
		{"周三给资料或清单，周五交方案", "周三", "周三", "2026-12-16"},
		{"周三交方案，具体日期待定", "周三", "", ""},
		{"周三、周五二选一交方案", "周三", "", ""},
		{"大后天交方案", "大后天交方案", "大后天", "2026-12-17"},
		{"大后天交方案", "大后天", "大后天", "2026-12-17"},
		{"周三给资料，周五交方案", "周三给资料，周五交方案", "周三", "2026-12-16"},
		{"周三给资料，周五交方案", "周三给资料，周五交方案", "周五", "2026-12-18"},
		{"周三给资料，周五或周六交方案", "周三", "周三", "2026-12-16"},
	} {
		t.Run(tc.body+tc.raw, func(t *testing.T) {
			s := testWorkspace(t)
			b := localAssignment(t, s, "dates", "请王工"+tc.body, []AssignmentRow{{ID: "a", Kind: "work", Title: "交方案", Quote: tc.quote, Due: tc.raw, Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "方案", Quote: "王工" + tc.body, Expected: tc.raw}}}})
			countWork(t, s.db, 0)
			check := func(stage string, r AssignmentRow) {
				if r.Due != tc.want || r.Waits[0].Expected != tc.want {
					t.Errorf("%s due=%q expected=%q want=%q", stage, r.Due, r.Waits[0].Expected, tc.want)
				}
			}
			check("draft", *b.Items[0].Assignment)
			_, e := s.ReviewBatch(reviewAssignment(b, "apply"))
			must(t, e)
			d, e := s.AssignmentDetails()
			must(t, e)
			check("saved", d[0].Row)
		})
	}
}

func TestAssignmentWaitingIdentityEvidence(t *testing.T) {
	s := testWorkspace(t)
	_, e := s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES('p',1,'person','张工')")
	must(t, e)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	const msg = "请王工提供资料"
	must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "m", Task: "wait", Sender: "user", Text: msg}))
	ref, e := a.RecordAssignment(h.SessionID, "m", "2026-12-13T16:01:00Z", "Asia/Shanghai")
	must(t, e)
	propose := func(name string) (Batch, error) {
		return s.stageAssignment(ref.ID, []AssignmentRow{{ID: "a", Kind: "work", Title: "资料", Quote: msg, Waits: []AssignmentWait{{Person: AssignmentRole{Name: name}, Body: "资料", Quote: msg}}}})
	}
	if _, e = propose("张工"); e != ErrConflict {
		t.Fatalf("unsupported wait accepted: %v", e)
	}
	countWork(t, s.db, 0)
	pending, e := s.BatchesByTask("wait")
	must(t, e)
	if len(pending) != 0 {
		t.Fatal("orphan draft")
	}
	b, e := propose("王工")
	must(t, e)
	q := editAssignment(b)
	q.Rows[0].Waits[0].Person = AssignmentRole{Name: "张工", Entity: &Ref{"entity", "p", 1}}
	b, e = s.EditAssignment(q)
	must(t, e)
	_, e = s.ReviewBatch(reviewAssignment(b, "apply"))
	must(t, e)
	d, e := s.AssignmentDetails()
	must(t, e)
	if w := d[0].Row.Waits[0]; w.Person.Entity == nil || w.Person.Entity.ID != "p" || d[0].Source.Body != msg {
		t.Fatal("manual selection or source lost", w)
	}
}

func TestAssignmentAdjacentDeadlines(t *testing.T) {
	const wed, fri = "2026-12-16", "2026-12-18"
	for _, tc := range []struct {
		body, dueQuote, waitQuote, due, expected string
	}{
		{"请王工周三给我资料，我周五交方案", "我周五交方案", "王工周三给我资料", fri, wed},
		{"请王工周三给我资料、我周五交方案", "我周五交方案", "王工周三给我资料", fri, wed},
		{"请王工周三给我资料，我周五交方案，或者周六交方案，二选一", "我周五交方案", "王工周三给我资料", "", wed},
		{"请王工周三给我资料，我周五或周六交方案", "我周五或周六交方案", "王工周三给我资料", "", wed},
		{"请王工周三或周四给我资料，我周五交方案", "我周五交方案", "王工周三", fri, ""},
		{"请王工周三给我资料，或者周四给我资料，我周五交方案", "我周五交方案", "周三", fri, ""},
		{"我周五交方案，或者周六交方案，请王工周三给我资料", "周五", "周三", "", wed},
		{"请王工周三给我资料、我周五或周六交方案", "周五", "周三", "", wed},
		{"请王工周三或周四给我资料、我周五或周六交方案", "周五", "周三", "", ""},
		{"请王工周三给我资料，我暂定周五交方案", "周五", "周三", "", wed},
		{"请王工周三给我资料，具体日期待定，我周五交方案", "周五", "周三", fri, ""},
		{"请王工周三给我资料，我周五交方案，周六交方案，二选一", "周五", "周三", "", wed},
	} {
		t.Run(tc.body, func(t *testing.T) {
			s := testWorkspace(t)
			b := localAssignment(t, s, "dates", tc.body, []AssignmentRow{{
				ID: "a", Kind: "work", Title: "交方案", Quote: tc.dueQuote, Due: map[string]string{fri: "周五"}[tc.due],
				Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "资料", Quote: tc.waitQuote, Expected: map[string]string{wed: "周三"}[tc.expected]}},
			}})
			verify := func(stage string, r AssignmentRow) {
				t.Helper()
				if r.Due != tc.due {
					t.Errorf("%s due=%q want %q", stage, r.Due, tc.due)
				}
				if len(r.Waits) != 1 || r.Waits[0].Expected != tc.expected {
					t.Errorf("%s waits=%v want %q", stage, r.Waits, tc.expected)
				}
			}
			verify("draft", *b.Items[0].Assignment)
			// A discussion starts unchecked. Explicit selection must preserve both dates.
			if !b.Items[0].Assignment.Selected {
				edit := editAssignment(b)
				edit.Rows[0].Selected = true
				edited, err := s.EditAssignment(edit)
				must(t, err)
				b = edited
			}
			_, e := s.ReviewBatch(reviewAssignment(b, "apply"))
			must(t, e)
			d, e := s.AssignmentDetails()
			must(t, e)
			if len(d) != 1 {
				t.Fatal("missing assignment", d)
			}
			verify("saved", d[0].Row)
		})
	}
}

func TestAssignmentPeriodAlternatives(t *testing.T) {
	const wed, fri = "2026-12-16", "2026-12-18"
	// Change only the period or the model's choice of day, never the action.
	for _, tc := range []struct{ body, due, expected string }{
		{"请王工周三上午给我资料，我周五上午交方案", fri, wed},
		{"请王工周三上午给我资料，我周五下午交方案", fri, wed},
		{"请王工周三上午给我资料，我周五上午或周六上午交方案", "", wed},
		{"请王工周三上午给我资料，我周五上午或周六下午交方案", "", wed},
		{"请王工周三上午或周四上午给我资料，我周五下午交方案", fri, ""},
		{"请王工周三上午或周四下午给我资料，我周五下午交方案", fri, ""},
		{"请王工周三上午给我资料，我周五上午交方案，或者周六上午交方案，二选一", "", wed},
		{"请王工周三上午给我资料，我周五上午交方案，或者周六下午交方案，二选一", "", wed},
		{"请王工周三上午给我资料，或者周四上午给我资料，我周五下午交方案", fri, ""},
		{"请王工周三上午给我资料，或者周四下午给我资料，我周五下午交方案", fri, ""},
		{"请王工周三早上九点给我资料、我周五下午三点交方案", fri, wed},
		{"请王工周三早或周四晚给我资料，我周五下午交方案", fri, ""},
		{"请王工周三早给我资料，我周五晚交方案，或者周六早交方案", "", wed},
		{"请王工周三早给我资料，我周五晚交方案", fri, wed},
		{"请王工周三早9点给我资料，我周五晚8点或周六早9点交方案", "", wed},
		{"请王工周三早上九点或周四下午三点给我资料，我周五晚上交方案", fri, ""},
		{"请王工周三中午给我资料，我周五上午 9:30 前交方案，或者周六下午 3:00 前交方案", "", wed},
		{"请王工周三上午或周四下午给我资料，我周五傍晚或周六早晨交方案", "", ""},
	} {
		dueHints, waitHints := []string{"周五"}, []string{"周三"}
		if tc.due == "" {
			dueHints = append(dueHints, "周六")
		}
		if tc.expected == "" {
			waitHints = append(waitHints, "周四")
		}
		for _, due := range dueHints {
			for _, wait := range waitHints {
				t.Run(tc.body+"/"+due+"/"+wait, func(t *testing.T) {
					s := testWorkspace(t)
					b := localAssignment(t, s, "periods", tc.body, []AssignmentRow{{
						ID: "a", Kind: "work", Title: "交方案", Quote: tc.body, Due: map[string]string{fri: due}[tc.due],
						Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "资料", Quote: tc.body, Expected: map[string]string{wed: wait}[tc.expected]}},
					}})
					check := func(stage string, r AssignmentRow) {
						t.Helper()
						if r.Due != tc.due {
							t.Errorf("%s due=%q want %q", stage, r.Due, tc.due)
						}
						if len(r.Waits) != 1 || r.Waits[0].Expected != tc.expected {
							t.Errorf("%s waits=%v want %q", stage, r.Waits, tc.expected)
						}
					}
					check("draft", *b.Items[0].Assignment)
					_, e := s.ReviewBatch(reviewAssignment(b, "apply"))
					must(t, e)
					details, e := s.AssignmentDetails()
					must(t, e)
					if len(details) != 1 || details[0].Source.Body != tc.body {
						t.Fatal("lost original message")
					}
					check("saved", details[0].Row)
				})
			}
		}
	}
}

func TestAssignmentPeriodOffsetsAndManualDates(t *testing.T) {
	const text = "请王工周三上午或周四下午给我资料，我周五上午或周六晚上交方案"
	for _, want := range []string{"周三", "周四", "周五", "周六"} {
		if assignmentDay(time.Now(), want, want, text) == "" {
			t.Fatal(want)
		}
	}
	s := testWorkspace(t)
	b := localAssignment(t, s, "edit", text, []AssignmentRow{{
		ID: "a", Kind: "work", Title: "交方案", Quote: "周六", Due: "",
		Waits: []AssignmentWait{{Person: AssignmentRole{Name: "王工"}, Body: "资料", Quote: "周三", Expected: ""}},
	}})
	q := editAssignment(b)
	if q.Rows[0].Due != "" || q.Rows[0].Waits[0].Expected != "" {
		t.Fatal("short quotes hid alternatives")
	}
	q.Rows[0].Due = "2026-12-19"
	q.Rows[0].Waits[0].Expected = "2026-12-17"
	edited, e := s.EditAssignment(q)
	must(t, e)
	_, e = s.ReviewBatch(reviewAssignment(edited, "apply"))
	must(t, e)
	details, e := s.AssignmentDetails()
	must(t, e)
	if len(details) != 1 || details[0].Row.Due != "2026-12-19" || details[0].Row.Waits[0].Expected != "2026-12-17" || details[0].Source.Body != text {
		t.Fatal("manual dates or source changed", details)
	}
}

func (s *Service) stageAssignment(id string, rows []AssignmentRow, permission ...ReportRequest) (out Batch, err error) {
	return s.stageAssignmentIntent(id, "assignment", rows, permission...)
}
