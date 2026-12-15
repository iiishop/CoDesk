package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPersonalNameProposal(t *testing.T) {
	t.Parallel()
	for _, q := range []string{"本人为林某", "我叫林某", "我的姓名更正为林某"} {
		c := conversation{question: q, stamp: "2026-12-13T12:00:00+08:00"}
		must(t, c.identityProposal(identityAction{"introduce", "林某"}))
		must(t, c.validatePrivate())
		must(t, c.bindName("林某"))
		if len(c.items) != 2 || len(c.items[0].Profile.Aliases) != 1 || c.items[0].Profile.Aliases[0].Text != "林某" {
			t.Error("missing name")
		}
	}
}

func personalCandidate(t *testing.T, a *Agent, s *Service) access.Ref {
	people, e := s.ListEntities("person")
	must(t, e)
	j := slices.IndexFunc(people, func(p Entity) bool { return p.Name == "本人" })
	if j < 0 {
		t.Fatal("missing candidate")
	}
	p := people[j]
	r := access.Ref{Kind: "field", ID: p.Ref.ID, Revision: p.Ref.Revision, Part: "name"}
	cat, e := a.AccessCatalog()
	must(t, e)
	if !slices.ContainsFunc(cat.Items, func(i AccessItem) bool { return i.Ref == r && i.Selectable }) {
		t.Fatal("accepted self candidate lacks selectable name at same revision")
	}
	for _, i := range cat.Items {
		if i.Ref.ID == r.ID && strings.HasPrefix(i.Ref.Part, "affiliation/") && i.Selectable {
			t.Fatal("whole affiliation exposed")
		}
	}
	return r
}

func TestPersonalNoSelfBinding(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	for idx, q := range []string{"我叫小王帮忙", "我叫个外卖", "我叫辆出租车", "我叫王帮忙", "我叫李过来", "我叫一辆车", "我叫人送货", "我叫小周开会", "我叫外卖", "我叫了车", "我叫谁", "他叫林某", "本人不是林某", "我叫林某吗？", "我叫他过来", "我叫什么", "请问我叫林某吗", "本人为公司工作", "我叫林某，另一个人叫许某"} {
		if a := d.send(d.plan(fmt.Sprint("ordinary", idx), q)); a.Batch != nil || a.Text != "收到。" {
			t.Fatal(q, a)
		}
	}
}

func testPersonalRecovery(t *testing.T, a *Agent, s *Service, makeReq func(string, string) ChatRequest, requests <-chan string) {
	self := personalCandidate(t, a, s)
	var origin access.Ref
	origin.Kind = "conversation_message"
	origin.Revision = 1
	must(t, s.db.QueryRow(selfOrigin+" AND v.object=?", self.ID).Scan(&origin.ID))
	var grants []access.Ref
	var manual []access.Ref
	for _, label := range []string{"合成一", "合成二"} {
		d, e := s.SaveDocument(DocumentDraft{Title: label, Markdown: label + "\n\nNEVER_UNSELECTED"})
		must(t, e)
		grants = append(grants, access.Ref{Kind: "document", ID: d.Ref.ID, Revision: d.Ref.Revision})
		manual = append(manual, access.Ref{Kind: "paragraph", ID: d.Ref.ID, Revision: d.Ref.Revision, Part: "1"})
	}
	grant := func(refs []access.Ref) {
		cat, e := a.AccessCatalog()
		must(t, e)
		cat.Draft.Bindings = nil
		for _, r := range refs {
			cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{cat.Channel}})
		}
		view, e := a.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(view.Token))
	}
	grant(grants)
	checkPreview := func(allowed bool) {
		q := makeReq("candidate", "合成预览")
		q.Sources = []access.Ref{self}
		_, e := a.PreviewChat(q)
		if (e == nil) != allowed {
			t.Fatal("name preview", e)
		}
	}
	checkPreview(false)
	all := append([]access.Ref{self}, manual...)
	blocked := func(refs []access.Ref) {
		q := makeReq("blocked", "合成预览")
		q.ManualOnly = true
		q.Sources = refs
		plan, e := a.PlanChat(q)
		must(t, e)
		if !slices.Equal(plan.Blocked, []int{0}) || plan.Request.Token != "" || len(plan.Parts) != 0 || len(requests) != 0 {
			t.Fatal("invalid plan", plan)
		}
	}
	blocked(all)
	send := func(task, question string, refs, exclude []access.Ref, parts ...string) ChatAnswer {
		t.Helper()
		q := makeReq(task, question)
		q.ManualOnly = true
		q.Sources = refs
		q.Excluded = exclude
		plan, e := a.PlanChat(q)
		must(t, e)
		if !slices.Equal(plan.Parts, parts) || len(requests) != 0 || plan.Request.Token == "" {
			t.Fatal("preview drift", plan)
		}
		q = plan.Request
		q.Confirmed = true
		ans, e := a.Chat(q)
		must(t, e)
		if len(requests) != 1 {
			t.Fatalf("requests: %d", len(requests))
		}
		var got struct {
			Question string
			Sources  []string
		}
		must(t, json.Unmarshal([]byte(<-requests), &got))
		if got.Question != question || !slices.Equal(got.Sources, parts) {
			t.Fatalf("unexpected model input %+v", got)
		}
		if _, e = a.Chat(q); e == nil || len(requests) != 0 {
			t.Fatal("replayed")
		}
		return ans
	}
	send("two", "合成预览", manual, nil, "合成一", "合成二")
	send("remove", "合成预览", manual, []access.Ref{self}, "合成一", "合成二")
	send("zero", "合成预览", nil, all)
	grants = append(grants, access.Ref{Kind: "entity", ID: self.ID, Revision: self.Revision})
	grant(grants)
	blocked(all)
	grant(append(grants, origin))
	checkPreview(true)
	t.Run("exclude_derived", func(t *testing.T) {
		q := makeReq("derived", "本人")
		q.Excluded = []access.Ref{origin}
		p, err := a.PlanChat(q)
		must(t, err)
		if slices.Contains(p.Request.Sources, self) {
			t.Fatal("automatic exclusion bypass")
		}
		q.Sources = []access.Ref{self}
		p, err = a.PlanChat(q)
		must(t, err)
		if p.Request.Token != "" || !slices.Equal(p.Blocked, []int{0}) || !slices.Equal(p.Reasons, []string{"excluded"}) || len(p.Parts) != 0 {
			t.Fatal("manual exclusion bypass", p.Reasons)
		}
	})
	stale := self
	stale.Revision++
	blocked(append([]access.Ref{stale}, manual...))
	send("three", "合成预览", all, nil, "本人", "合成一", "合成二")
	before, e := s.ResolveEntity(self.ID)
	must(t, e)
	answer := send("introduce", "本人为林某", []access.Ref{self}, nil, "本人")
	if answer.Batch == nil || answer.Batch.Items[0].Target != self.ID || answer.Batch.Items[0].Base != self.Revision {
		t.Fatal("unbound identity", answer)
	}
	check := func(name string) {
		p, e := s.ResolveEntity(self.ID)
		must(t, e)
		if !slices.Equal(p.Affiliations, before.Affiliations) || len(p.Affiliations) != 1 {
			t.Fatal("affiliations changed")
		}
		var got []string
		for _, alias := range p.Aliases {
			if alias.Scope == selfAlias {
				got = append(got, alias.Text)
			}
		}
		if name == "" && len(got) != 0 || name != "" && !slices.Equal(got, []string{name}) {
			t.Fatal("alias", got)
		}
		var count int
		must(t, s.db.QueryRow("SELECT count(*) FROM entity WHERE kind='person' AND deleted=0").Scan(&count))
		if count != 2 {
			t.Fatal("duplicate identity")
		}
	}
	check("")
	reviewCapture(t, s, *answer.Batch, "apply")
	check("林某")
	blocked(all)
	fix := send("correct", "我的姓名更正为周某", nil, nil)
	if fix.Batch == nil {
		t.Fatal("missing correction", fix)
	}
	updated := reviewCapture(t, s, *fix.Batch, "apply")
	check("周某")
	reviewCapture(t, s, updated, "revert")
	check("林某")
}

func TestManualPersonPlan(t *testing.T) {
	t.Parallel()
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", Model: "fixture", APIKey: "synthetic", BaseURL: "http://127.0.0.1:19001"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	obj, e := s.SaveEntity(EntityDraft{Name: "本人", Kind: "person", Bio: "NEVER_BIO"})
	must(t, e)
	r := personalCandidate(t, a, s)
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM object_version WHERE object=?", obj.Ref.ID).Scan(&n))
	if n != 0 {
		t.Fatal("unexpected generated version")
	}
	cat, e := a.AccessCatalog()
	must(t, e)
	q := ChatRequest{Scope: "private", Task: "manual", Model: cfg.Model, BaseURL: cfg.BaseURL, Question: "查询本人", Version: cat.Draft.Version, Channel: cat.Channel, SessionID: h.SessionID, Sources: []access.Ref{r}}
	if _, e = a.PreviewChat(q); e == nil {
		t.Fatal("manual consent bypass")
	}
	for _, mode := range []string{"local", "models"} {
		b := AccessBinding{Ref: access.Ref{Kind: "entity", ID: r.ID, Revision: r.Revision}, AI: mode}
		if mode == "models" {
			b.Models = []string{cat.Channel}
		}
		cat.Draft.Bindings = []AccessBinding{b}
		v, e := a.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(v.Token))
		cat, e = a.AccessCatalog()
		must(t, e)
		q.Version = cat.Draft.Version
		_, e = a.PreviewChat(q)
		if (e == nil) != (mode == "models") {
			t.Fatal(mode, e)
		}
	}
	q.Sources = nil
	lookupFixture(t, s, &q, modelLookup{Scope: "workspace", Query: "本人"})
	plan, e := a.PlanChat(q)
	must(t, e)
	if !slices.Equal(plan.Parts, []string{"本人"}) {
		t.Fatal("missing relevant authorized name", plan.Parts)
	}
	q.Excluded = []access.Ref{r}
	plan, e = a.PlanChat(q)
	must(t, e)
	if len(plan.Parts) > 0 {
		t.Fatal("excluded name reappeared")
	}
}

func TestNameAmbiguityRollsBackOnlyReview(t *testing.T) {
	t.Parallel()
	s := testWorkspace(t)
	for _, name := range []string{"本人", "林某"} {
		_, e := s.SaveEntity(EntityDraft{Kind: "person", Name: name})
		must(t, e)
	}
	before := jobRows(t, s)
	c := conversation{s: s, question: "我叫林某", stamp: "2026-12-13T12:00:00+08:00"}
	c.result.Text = "请核对姓名。"
	must(t, c.proposeName())
	must(t, c.validatePrivate())
	must(t, c.bindName("林某"))
	must(t, s.transaction(func(tx *sql.Tx) error {
		return c.submitReview(tx, "ambiguous-self", true)
	}))
	if got := jobRows(t, s); got != before || c.result.Batch != nil || c.result.Text != "请核对姓名。" || c.result.ReviewNote == "" || c.result.RetryReview {
		t.Fatal("partial review", got, c.result)
	}
}

func TestTodayEmploymentThenSelf(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	s := d.s
	const statement = todayEmployment
	d.chatClock = func() time.Time { return time.Date(2026, 12, 13, 12, 0, 0, 0, time.FixedZone("CST", 28800)) }
	hire := grounded(strings.ReplaceAll(secondStage, "2026-12-14", "2026-12-13"), hireFacts("2026-12-13", "入职"))
	d.respond <- fixtureTool{"codesk_stage", hire}
	a := d.send(d.plan("employment", statement))
	if a.Batch == nil {
		t.Fatal(a)
	}
	reviewCapture(t, s, *a.Batch, "apply")
	next := d.identity(d.plan("identity", "本人为林某"), "introduce", "林某")
	if next.Batch == nil {
		t.Fatal(next)
	}
	reviewCapture(t, s, *next.Batch, "apply")
	var ok bool
	must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM entity WHERE kind='person')=1 AND
 (SELECT count(*) FROM conversation_message WHERE body IN (?,?))=2 AND
 EXISTS(SELECT 1 FROM entity_alias n JOIN entity_affiliation a ON n.entity_id=a.entity_id
 JOIN entity d ON d.id=a.department_id JOIN entity o ON o.id=a.organization_id
 WHERE n.alias='林某' AND a.title='技术管培生' AND o.name='甲公司' AND d.name='研发办公室'
 AND datetime(a.valid_from)='2026-12-12 16:00:00')`, statement, "本人为林某").Scan(&ok))
	if !ok {
		t.Fatal("employment or provenance lost")
	}
}

func TestRejectBoardRename(t *testing.T) {
	t.Parallel()
	if _, e := parseDrawing([]byte(`{"item":{"canvas":{"target":"last","title":"研发进展","changes":[{"action":"left","label":"办公室"}]}}}`), "修改标题", nil); e != errClarify {
		t.Fatal(e)
	}
}
func TestAmbiguousHeading(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	for j, q := range []string{"把刚才那张图的画布名称改成研发进展", "把刚才那张图的标题或板名改成研发进展", "把刚才那张图标题改成其他内容", "把刚才那张图的标题改成研发进展"} {
		d.reply <- "请明确要更改的元素。"
		a := d.send(d.plan(fmt.Sprint("heading", j), q))
		if a.Canvas || a.Batch != nil || a.Text != "请明确要更改的元素。" {
			t.Fatal(a)
		}
	}
}

const todayEmployment = "我今天入职甲公司研发办公室，岗位是技术管培生"
const thirdQuestion = "我叫什么，在哪个部门，今天是什么岗位？"

func TestTodayThirdQuestionPi(t *testing.T) {
	t.Parallel()
	runPiCorrection(t, todayEmployment, strings.ReplaceAll(secondStage, "2026-12-14", "2026-12-13"), 4)
}

func verifyThreeQuestions(t *testing.T, a *Agent, s *Service, makeReq func(string, string) ChatRequest, requests <-chan string) {
	ask := func(task, question string, refs ...access.Ref) ChatAnswer {
		q := makeReq(task, question)
		q.IncludeHistory = true
		if task == "follow" {
			q.LookupOf = "initial"
		}
		must(t, a.AppendChatMessage(q.SessionID, ChatMessage{Sender: "user", ID: "m" + task, Task: task, Text: question}))
		q.Sources = refs
		p, e := a.PlanChat(q)
		must(t, e)
		if len(p.Blocked) > 0 || p.Request.Token == "" {
			t.Fatal(p)
		}
		p.Request.Confirmed = true
		ans, e := a.Chat(p.Request)
		must(t, e)
		return ans
	}
	apply := func(ans ChatAnswer) {
		if ans.Batch == nil {
			t.Fatal(ans)
		}
		reviewCapture(t, s, *ans.Batch, "apply")
	}
	apply(ask("hire", todayEmployment))
	brief, e := s.SaveDocument(DocumentDraft{Title: "轮岗", Markdown: "本月有两个轮岗岗位。杏仁17"})
	must(t, e)
	_, e = s.SaveEntity(EntityDraft{Kind: "person", Name: "NEVER_岗位"})
	must(t, e)
	self := personalCandidate(t, a, s)
	grant := func() {
		c, e := a.AccessCatalog()
		must(t, e)
		c.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: brief.Ref.ID, Revision: brief.Ref.Revision}, AI: "models", Models: []string{c.Channel}}}
		for _, item := range c.Items {
			if item.Ref.Kind == "conversation_message" || item.Ref.ID == self.ID && item.Ref.Kind == "entity" {
				c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: item.Ref, AI: "models", Models: []string{c.Channel}})
			}
		}
		v, e := a.PreviewAccess(c.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(v.Token))
	}
	grant()
	ans := ask("identity", "本人为林某", self)
	if ans.Batch == nil || ans.Batch.Items[0].Target != self.ID || len(requests) != 1 {
		t.Fatal(ans)
	}
	<-requests
	apply(ans)
	grant()
	initial := ask("initial", thirdQuestion)
	if !initial.Lookup || len(requests) != 1 {
		t.Fatal(initial)
	}
	if raw := <-requests; strings.Contains(raw, "林某") || strings.Contains(raw, todayEmployment) {
		t.Fatal(raw)
	}
	answer := ask("follow", thirdQuestion)
	if len(requests) != 1 {
		t.Fatal(answer)
	}
	raw := <-requests
	if strings.Contains(raw, "杏仁17") || !strings.Contains(raw, todayEmployment) || !strings.Contains(raw, "本人为林某") || answer.Batch != nil || !strings.Contains(answer.Text, "林某") {
		t.Fatal(raw, answer)
	}
}

type fixtureTool struct{ name, args string }

type identityDesk struct {
	lastTools        *atomic.Pointer[string]
	beforeScopeReply chan func()
	directLookup     bool
	*Agent
	person, session string
	plan            func(string, string) ChatPlan
	send            func(ChatPlan) ChatAnswer
	wire            chan string
	respond         chan fixtureTool
	refine          chan string
	reply           chan string
}

func identityTestDesk(t *testing.T, stage bool) *identityDesk {
	s := testWorkspace(t)
	me, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "本人"})
	must(t, e)
	return identityDeskFor(t, s, me.Ref.ID, stage)
}

func identityDeskFor(t *testing.T, s *Service, person string, stage bool) *identityDesk {
	t.Helper()
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, e)
	t.Cleanup(func() { bridge.Close() })
	var policy atomic.Pointer[string]
	wire := make(chan string, 16)
	beforeScopeReply := make(chan func(), 1)
	var lastTools atomic.Pointer[string]
	reply := make(chan string, 3)
	respond := make(chan fixtureTool, 1)
	refine := make(chan string, 1)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Tools    json.RawMessage
			Messages []struct{ Content json.RawMessage }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) != 2 && (len(req.Messages) != 4) || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("unexpected request")
			w.WriteHeader(400)
			return
		}
		var parts []struct{ Type, Text string }
		// Tool-free Pi generation sends one text string. Require its exact
		// decision envelope, keeping the tool request assertion unchanged.
		var plain string
		var scope scopeInput
		if json.Unmarshal(req.Messages[1].Content, &plain) == nil && decodeArgs([]byte(plain), &scope) == nil && len(scope.Fragments) > 0 {
			select {
			case before := <-beforeScopeReply:
				before()
			default:
			}
			// Synthetic private classifier. Return citations and IDs. Never alter
			// the actual requests captured on the audience wire.
			result := struct {
				scopeAnswer
				Lookup   *factQuote  `json:"lookup"`
				Required []factQuote `json:"required"`
			}{scopeAnswer: scopeAnswer{Facts: []factQuote{}, Audience: scope.Purpose, Allow: []string{}, Deny: []string{}}, Required: []factQuote{}}

			latestRetest := "周三复测"
			for _, part := range scope.Fragments {
				if part.Kind == "input" && strings.Contains(part.Text, "周四复测") {
					latestRetest = "周四复测"
				}
			}
			for _, part := range scope.Fragments {
				if strings.Contains(part.Text, "HIDDEN_") {
					t.Error("denied source reached classifier")
				}
				if part.Denied || strings.Contains(part.Text, "报价") || strings.Contains(part.Text, "单价") {
					result.Deny = append(result.Deny, part.ID)
				} else if part.Kind == "input" && strings.Contains(part.Text, "周五回访") {
					fact := factQuote{part.ID, "周五回访"}
					result.Facts = append(result.Facts, fact)
					result.Required = append(result.Required, fact)
				} else if part.Kind == "input" && strings.Contains(part.Text, latestRetest) {
					fact := factQuote{part.ID, latestRetest}
					result.Facts = append(result.Facts, fact)
					result.Required = append(result.Required, fact)
				} else if part.Kind == "input" && strings.Contains(part.Text, "南仓") {
					fact := factQuote{part.ID, "南仓"}
					result.Facts = append(result.Facts, fact)
					if !scope.ManualOnly && !scope.AfterLookup {
						result.Lookup = &fact
					}
				} else if part.Kind == "input" {
					result.Deny = append(result.Deny, part.ID)
				} else {
					result.Allow = append(result.Allow, part.ID)
					if strings.Contains(part.Text, "试用两台") {
						result.Required = append(result.Required, factQuote{part.ID, "试用两台"})
					}
				}
			}
			body, err := json.Marshal(result)
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: "+`{"id":"scope","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n", body)
			return
		}
		var flow decisionInput
		if json.Unmarshal(req.Messages[1].Content, &plain) == nil && decodeArgs([]byte(plain), &flow) == nil && len(flow.Inputs) > 0 {
			parts = append(parts, struct{ Type, Text string }{"text", plain})
		} else if json.Unmarshal(req.Messages[1].Content, &parts) != nil || len(parts) != 1 || parts[0].Type != "text" {
			t.Error("unexpected content")
			w.WriteHeader(400)
			return
		}
		if len(req.Messages) == 2 {
			var sys string
			if json.Unmarshal(req.Messages[0].Content, &sys) != nil {
				t.Error("missing policy")
			}
			policy.Store(&sys)
			tools := string(req.Tools)
			lastTools.Store(&tools)
			wire <- parts[0].Text
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if (stage || len(respond) > 0) && len(req.Messages) == 2 || len(req.Messages) == 4 && len(refine) > 0 {
			call := fixtureTool{"codesk_stage", `{"item":{"identity":{"action":"introduce","name":"无来源姓名"}}}`}
			if len(req.Messages) == 4 {
				call.args = <-refine
			} else if len(respond) > 0 {
				call = <-respond
			}
			args, err := json.Marshal(call.args)
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			fmt.Fprintf(w, "data: "+`{"id":"a","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"spoof%d","type":"function","function":{"name":"%s","arguments":%s}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`+"\n\ndata: [DONE]\n\n", len(req.Messages), call.name, args)
			return
		}
		text := "收到。"
		select {
		case text = <-reply:
		default:
		}
		fmt.Fprint(w, "data: "+`{"id":"a","choices":[{"index":0,"delta":{"role":"assistant","content":"`+text+`"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`+"\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(api.Close)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return bridge })
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", Model: "fixture", BaseURL: api.URL + "/v1", APIKey: "synthetic"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	d := &identityDesk{lastTools: &lastTools, beforeScopeReply: beforeScopeReply, Agent: a, session: h.SessionID, person: person, wire: wire, respond: respond, refine: refine, reply: reply}

	d.plan = func(task, text string) ChatPlan {
		t.Helper()
		cat, e := a.AccessCatalog()
		must(t, e)
		p, e := a.PlanChat(ChatRequest{Task: task, Question: text, Scope: "private", SessionID: d.session, Channel: cat.Channel, Version: cat.Draft.Version, Model: cfg.Model, BaseURL: cfg.BaseURL, IncludeHistory: true})
		must(t, e)
		if len(wire) != 0 || p.Request.Token == "" {
			t.Fatal("unexpected preview", p)
		}
		return p
	}
	d.send = func(p ChatPlan) ChatAnswer {
		t.Helper()
		q := p.Request
		must(t, a.AppendChatMessage(q.SessionID, ChatMessage{Sender: "user", Task: q.Task, ID: "m" + q.Task, Text: q.Question}))
		q.Confirmed = true
		ans, e := a.Chat(q)
		must(t, e)
		want, e := chatInput(q.Question, p.Parts, p.Context)
		must(t, e)
		if len(wire) != 1 || <-wire != want {
			t.Fatal("preview and model input differ")
		}
		if q.LookupOf != "" {
			var raw string
			must(t, d.s.db.QueryRow("SELECT ids FROM agent_context WHERE task=?", q.Task).Scan(&raw))
			var receipt chatSelection
			must(t, json.Unmarshal([]byte(raw), &receipt))
			if paged(receipt.Used.Scope) {
				if receipt.Page == nil || *receipt.Page != p.page || p.Incomplete != p.page.incomplete() || !slices.Equal(receipt.Memory, q.Memory) || !strings.Contains(*policy.Load(), p.page.instruction()) {
					t.Fatal("page preview, Pi and receipt disagree", q.Task)
				}
				t.Logf("verified page %s %s %d%s", q.Task, receipt.Used.Scope, receipt.Used.Offset, p.page.instruction())
			}
		}
		t.Logf("preview matched initial Pi input for %s: %s", q.Task, want)
		return ans
	}
	return d
}

func TestIdentityMemoryPi(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	a, s, plan, send, wire := d.Agent, d.s, d.plan, d.send, d.wire
	for i, text := range []string{"我叫小王帮忙", "我叫个外卖", "我叫辆出租车"} {
		ans := send(plan(fmt.Sprint("action", i), text))
		if ans.Batch != nil || ans.Text != "收到。" || ans.RetryReview {
			t.Errorf("action became a proposal: %s %+v", text, ans.Batch)
		}
	}
	apply := func(task, text string) Batch {
		ans := d.identity(plan(task, text), map[string]string{"first": "introduce", "fix": "correct"}[task], map[string]string{"first": "林甲", "fix": "林乙"}[task])
		if ans.Batch == nil {
			t.Fatal("missing proposal", ans)
		}
		return reviewCapture(t, s, *ans.Batch, "apply")
	}
	apply("first", "我叫林甲")
	fix := apply("fix", "我的姓名更正为林乙")
	check := func(p ChatPlan, want, absent string) {
		t.Helper()
		input, e := chatInput(p.Request.Question, p.Parts, p.Context)
		must(t, e)
		if !strings.Contains(input, want) || strings.Contains(input, absent) {
			t.Errorf("want %q without %q, got %s", want, absent, input)
		}
	}
	old := d.lookup(t, "before", "现在叫什么？", "currentName")
	check(old, "林乙", "林甲")
	reviewCapture(t, s, fix, "revert")
	current, e := s.ResolveEntity(d.person)
	must(t, e)
	if len(current.Aliases) != 1 || current.Aliases[0].Text != "林甲" {
		t.Fatal(current.Aliases)
	}
	old.Request.Confirmed = true
	if _, e = a.Chat(old.Request); e == nil || len(wire) != 0 {
		t.Fatal("stale preview dispatched", e)
	}
	after := d.lookup(t, "after", "现在叫什么？", "currentName")
	check(after, "林甲", "林乙")
	send(after)
	for _, id := range []string{"mfirst", "mfix"} {
		must(t, a.SetChatMemory(id, after.Request.Channel, "allow"))
	}
	d.session, e = a.SwitchChatSession(d.session, "")
	must(t, e)
	across := d.lookup(t, "across", "我的姓名现在是什么？", "currentName")
	check(across, "林甲", "林乙")
	send(across)
	// A second grant on the capture must not bypass undo through raw recall.
	cat, e := a.AccessCatalog()
	must(t, e)
	for _, item := range cat.Items {
		if item.Ref.Kind == "conversation_message" && item.Selectable {
			cat.Draft.Bindings = append(cat.Draft.Bindings, AccessBinding{Ref: item.Ref, AI: "models", Models: []string{cat.Channel}})
		}
	}
	if len(cat.Draft.Bindings) < 2 {
		t.Fatal("missing captured statements")
	}
	grant, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(grant.Token))
	raw := d.lookup(t, "raw", "我的姓名现在是什么？", "currentName")
	check(raw, "林甲", "林乙")
	if !strings.Contains(strings.Join(raw.Parts, ""), "林甲") {
		t.Fatal("missing current raw source", raw)
	}
	send(raw)
	must(t, a.SetChatMemory("mfirst", across.Request.Channel, "forget"))
	forgot := d.lookup(t, "forgot", "我的姓名现在是什么？", "currentName")
	check(forgot, "我的姓名", "林甲")
	check(forgot, "我的姓名", "林乙")
	send(forgot)
	const job = "我是林夏，和甲公司 CTO 面试后入职甲公司研发办公室，任技术管培生。"
	if ans := send(plan("job", job)); ans.Batch != nil {
		t.Fatal("automatic binding", ans)
	}
	for j, text := range []string{"核对轮岗名额", "部门信息", "我是谁，在哪个部门任职？", "本月岗位", "研发办公室的画布"} {
		send(plan(fmt.Sprint("noise", j), text))
	}
	follow := d.lookupTerm(t, "employment", thirdQuestion, `{"scope":"history","query":"技术管培生"}`)
	check(follow, job, "林乙")
	send(follow)
	page, e := a.SearchChat(ChatQuery{Query: "林乙", Kinds: []string{"chat"}, States: []string{"user"}})
	must(t, e)
	if len(page.Hits) != 1 || page.Hits[0].Ref.ID != "mfix" {
		t.Fatal("history lost", page)
	}
}

// Construct a legacy pending review as it would have been stored before
// the intent check. The signed payload itself is consistent.
func TestLegacyAmbiguousNameCannotBeApplied(t *testing.T) {
	t.Parallel()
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
