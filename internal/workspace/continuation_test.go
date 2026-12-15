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

const firstTurn = "我在12月3号和甲公司的CTO张某进行了一场面试"
const secondTurn = "我现在属于甲公司的研发办公室，明天（12月14号）开始上班，岗位是技术管培生"
const firstStage = `{"item":{"items":[
{"id":"o","kind":"entity","title":"甲公司","profile":{"kind":"organization"}},
{"id":"p","kind":"entity","title":"张某","profile":{"kind":"person","affiliations":[{"organizationId":"@o","title":"CTO","isCurrent":true}]}},
{"id":"e","kind":"exchange","title":"面试","participants":["@p","@o"],"occurredAt":"2026-12-03T00:00:00+08:00"},
{"id":"r","kind":"claim","title":"职位","subjectId":"@p","predicate":"position","value":"CTO","layer":"fact"},
{"id":"i","kind":"claim","title":"面试","subjectId":"@p","predicate":"interview","value":"12月3号面试","layer":"fact"}]}}`
const secondStage = `{"item":{"items":[
{"id":"o","kind":"entity","title":"甲公司","profile":{"kind":"organization"}},
{"id":"d","kind":"entity","title":"研发办公室","profile":{"kind":"team","organizationId":"@o"}},
{"id":"p","kind":"entity","title":"本人","profile":{"kind":"person","affiliations":[{"organizationId":"@o","departmentId":"@d","title":"技术管培生","validFrom":"2026-12-14T00:00:00+08:00","isCurrent":true}]}},
{"id":"e","kind":"exchange","title":"入职","participants":["@p"]}]}}`

const fromTomorrow = "张某是甲公司的CTO，我从明天（12月14号）起在甲公司的研发办公室上班，岗位是技术管培生"

const commaTurn = "张某是甲公司的CTO，我从明天（12月14号）起，在甲公司的研发办公室上班，岗位是技术管培生"
const undatedTurn = "我现在属于甲公司的研发办公室，岗位是技术管培生"
const forgedDate = "2020-01-01T00:00:00+08:00"

func jobClaims(stage string) string {
	return strings.TrimSuffix(stage, `]}}`) + `,
 {"id":"role","kind":"claim","title":"职位","subjectId":"@p","predicate":"position","value":"技术管培生","layer":"fact"},
 {"id":"org","kind":"claim","title":"归属","subjectId":"@p","predicate":"works_at","objectId":"@o","layer":"fact"}]}}`
}

func undated(stage string) string {
	return strings.Replace(stage, `"validFrom":"2026-12-14T00:00:00+08:00",`, "", 1)
}

func jobEvent(at string) string {
	return strings.Replace(secondStage, `"title":"入职"`, `"title":"入职","occurredAt":"`+at+`"`, 1)
}

func foldedJob() string {
	return strings.NewReplacer("甲公司", "甲公司的研发办公室",
		`{"id":"d","kind":"entity","title":"研发办公室","profile":{"kind":"team","organizationId":"@o"}},`, "",
		`"departmentId":"@d",`, "").Replace(secondStage)
}

func TestContinuation(t *testing.T) {
	t.Parallel()
	s := testWorkspace(t)
	for j, q := range []string{firstTurn, secondTurn} {
		c := conversation{s: s, question: q, stamp: time.Date(2026, 12, 13, 12, 0, 0, 0, time.FixedZone("CST", 8*3600)).Format(time.RFC3339), sources: map[string]Citation{}}
		_, e := c.tool(t.Context(), "codesk_search", json.RawMessage(`{"query":"甲公司"}`))
		must(t, e)
		_, e = c.tool(t.Context(), "codesk_stage", json.RawMessage([]string{firstStage, secondStage}[j]))
		if e != nil {
			t.Fatalf("turn %d stage: %v", j+1, e)
		}
		must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, []string{"first", "second"}[j]) }))
		b := reviewCapture(t, s, *c.result.Batch, "apply")
		t.Log(j+1, len(b.Items), b.State)
	}
}
func TestChatPreviewBound(t *testing.T) {
	t.Parallel()
	a, err := NewAgent(testWorkspace(t), t.TempDir(), nil)
	must(t, err)
	if _, err = a.PreviewChat(ChatRequest{Question: "你好"}); err == nil {
		t.Fatal("missing target")
	}
}

func TestPrivatePiTurns(t *testing.T) {
	t.Parallel()
	runPiCorrection(t, secondTurn, secondStage, 4)
}

func TestEmploymentCorrection(t *testing.T) {
	t.Parallel()
	t.Run("comma", func(t *testing.T) { runPiCorrection(t, commaTurn, jobClaims(secondStage), 6) })
	t.Run("undated", func(t *testing.T) { runPiCorrection(t, undatedTurn, jobClaims(undated(secondStage)), 6) })
}

func standaloneEvent(title, date string) string {
	return fmt.Sprintf(`{"item":{"items":[{"id":"p","kind":"entity","title":"本人","profile":{"kind":"person"}},{"id":"e","kind":"exchange","title":%q,"participants":["@p"],"occurredAt":%q}]}}`, title, date)
}

// A proposal can omit either employment or the date independently.
func actorStage(job bool, participants []string, date string) string {
	stage := standaloneEvent("工作记录", date)
	if job {
		stage = strings.Replace(jobEvent(date), "入职", "工作记录", 1)
	}
	if slices.Contains(participants, "@other") {
		stage = strings.Replace(stage, `{"id":"e"`, `{"id":"other","kind":"entity","title":"张某","profile":{"kind":"person"}},{"id":"e"`, 1)
	}
	refs, _ := json.Marshal(participants)
	return strings.Replace(stage, `"participants":["@p"]`, `"participants":`+string(refs), 1)
}

func TestEventParticipants(t *testing.T) {
	t.Parallel()
	for _, path := range []struct {
		name string
		job  bool
	}{{"event", false}, {"employment", true}} {
		for _, actors := range []struct {
			name  string
			ids   []string
			valid bool
		}{
			{"self", []string{"@p"}, true},
			{"interviewer", []string{"@other"}, false},
			{"mixed", []string{"@p", "@other"}, false},
			{"none", []string{}, true},
		} {
			for _, date := range []struct {
				name, value string
				valid       bool
			}{
				{"correct", "2026-12-14T00:00:00+08:00", true},
				{"empty", "", true},
				{"conflicting", forgedDate, false},
			} {
				t.Run(path.name+"/"+actors.name+"/"+date.name, func(t *testing.T) {
					s := testWorkspace(t)
					c := conversation{s: s, question: commaTurn, stamp: "2026-12-13T12:00:00+08:00", searches: []string{"甲公司"}}
					_, err := c.privateTool(nil)(t.Context(), "codesk_stage", []byte(grounded(actorStage(path.job, actors.ids, date.value), hireFacts("2026-12-14", "工作记录"))))
					must(t, err)
					var want error
					if !actors.valid || !date.valid {
						want = errClarify
					}
					if err = c.validatePrivate(); !errors.Is(err, want) {
						t.Fatalf("got %v want %v", err, want)
					}
					if want != nil {
						return
					}
					event := c.items[len(c.items)-1]
					if !slices.Equal(event.Participants, actors.ids) || event.OccurredAt != date.value {
						t.Fatal("event changed")
					}
					must(t, s.transaction(func(tx *sql.Tx) error { return c.submit(tx, "actor") }))
					b := reviewCapture(t, s, *c.result.Batch, "apply")
					if b.State != "applied" {
						t.Fatal(b.State)
					}
					var stored string
					must(t, s.db.QueryRow("SELECT occurred_at FROM exchange WHERE body=? AND deleted=0", commaTurn).Scan(&stored))
					expected := ""
					if date.value != "" {
						expected = "2026-12-13T16:00:00.000000000Z"
					}
					if stored != expected {
						t.Fatalf("event date %q, want %q", stored, expected)
					}
					names := ""
					if len(actors.ids) > 0 {
						names = "本人"
					}
					assertParticipants(t, s, commaTurn, names)
				})
			}
		}
	}
}

func assertParticipants(t *testing.T, s *Service, body, want string) {
	t.Helper()
	var names string
	must(t, s.db.QueryRow(`SELECT coalesce(group_concat(p.name),'')
 FROM exchange e JOIN exchange_participant ep ON ep.exchange_id=e.id
 JOIN entity p ON p.id=ep.entity_id WHERE e.body=? AND e.deleted=0`, body).Scan(&names))
	if names != want {
		t.Fatalf("participants %q, want %q", names, want)
	}
}

func TestStandaloneEventCorrection(t *testing.T) {
	t.Parallel()
	t.Run("actor", func(t *testing.T) {
		runPiCorrection(t, commaTurn, standaloneEvent("入职", ""), 2)
	})
	t.Run("dated", func(t *testing.T) {
		runPiCorrection(t, secondTurn, standaloneEvent("到岗", "2026-12-13T16:00:00Z"), 2)
	})
	t.Run("undated", func(t *testing.T) {
		runPiCorrection(t, undatedTurn, standaloneEvent("入职", ""), 2)
	})
}

const orgTurn = "张某现在在乙公司，" + secondTurn
const companyDraft = `{"id":"o","kind":"entity","title":"甲公司","profile":{"kind":"organization"}},`
const teamDraft = `{"id":"d","kind":"entity","title":"研发办公室","profile":{"kind":"team","organizationId":"@o"}},`

func workplaceEvent(refs []string, drafts string) string {
	return strings.Replace(actorStage(false, refs, ""), `{"id":"p"`, drafts+`{"id":"p"`, 1)
}

func TestEventOrganizations(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		refs []string
	}{
		{"self", []string{"@p"}},
		{"none", []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runPiCorrection(t, orgTurn, workplaceEvent(tc.refs, companyDraft+teamDraft), 4)
		})
	}
}

type interviewSnapshot struct{ company, person, exchange, date string }

// Compare identities and the first interview's actual relationships, including
// after a rejected proposal that could otherwise replace rows in place.
func interviewGraph(t *testing.T, s *Service) interviewSnapshot {
	t.Helper()
	var graph interviewSnapshot
	must(t, s.db.QueryRow(`SELECT o.id,p.id,e.id,e.occurred_at
 FROM entity_affiliation a JOIN entity o ON o.id=a.organization_id JOIN entity p ON p.id=a.entity_id
 JOIN exchange_participant ep ON ep.entity_id=p.id JOIN exchange e ON e.id=ep.exchange_id
 WHERE e.body=? AND e.deleted=0 AND o.deleted=0 AND p.deleted=0 AND o.name='甲公司' AND p.name='张某' AND a.title='CTO'`, firstTurn).Scan(&graph.company, &graph.person, &graph.exchange, &graph.date))
	return graph
}

func runPiCorrection(t *testing.T, finalText, standard string, wantItems int) {
	var suggestion atomic.Pointer[string]

	day, event := "2026-12-14", "入职"
	if finalText == todayEmployment {
		day = "2026-12-13"
	}
	if finalText == undatedTurn {
		day = ""
	}
	if wantItems == 2 && finalText == secondTurn {
		event = "到岗"
	}
	if finalText == orgTurn {
		event = "工作记录"
	}
	basis := hireFacts(day, event)
	standard = grounded(standard, basis)
	suggestion.Store(&standard)
	s := testWorkspace(t)
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, filepath.Join(t.TempDir(), "pi"))
	must(t, e)
	defer bridge.Close()
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return bridge })
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	if finalText != todayEmployment {
		must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "history", Sender: "user", Text: "NEVER_HISTORY"}))
	}
	doc, e := s.SaveDocument(DocumentDraft{Title: "NEVER_TITLE", Markdown: "ONLY_SELECTED\n\nNEVER_PARAGRAPH"})
	must(t, e)
	requests := make(chan string, 32)
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct{ Content any }
			Model    string
			Tools    []any
		}
		if r.URL.Path != "/chat/completions" || json.NewDecoder(r.Body).Decode(&req) != nil || req.Model != "fixture" || len(req.Messages) < 2 {
			t.Error("unexpected Pi request")
			w.WriteHeader(400)
			return
		}
		calls.Add(1)
		input := fmt.Sprint(req.Messages[1].Content)
		wantTools := 3
		// Only the planned three-question scenario may retrieve additional
		// evidence. Manual, retry and explicit preview requests cannot.
		if finalText != todayEmployment {
			wantTools = 2
			for _, tool := range req.Tools {
				if strings.Contains(fmt.Sprint(tool), "codesk_lookup") {
					t.Error("manual lookup exposed")
				}
			}
		}
		if strings.Contains(input, "合成表格内容") {
			wantTools = 0
		}
		if len(req.Tools) != wantTools {
			t.Errorf("tools %d want %d", len(req.Tools), wantTools)
		}
		if strings.Contains(input, "错误格式重试") {
			var got struct {
				Question string
				Sources  []string
			}
			body := req.Messages[1].Content.([]any)[0].(map[string]any)["text"].(string)
			if json.Unmarshal([]byte(body), &got) != nil || got.Question != "错误格式重试" || !slices.Equal(got.Sources, []string{"原始证据"}) {
				t.Error("review input changed", body)
			}
		}
		personal := strings.Contains(input, thirdQuestion) || strings.Contains(input, "合成预览") || strings.Contains(input, "本人为林某") || strings.Contains(input, "姓名更正为")
		if personal && len(req.Messages) == 2 && wantTools == 0 {
			requests <- req.Messages[1].Content.(string)
		} else if personal && len(req.Messages) == 2 {
			requests <- req.Messages[1].Content.([]any)[0].(map[string]any)["text"].(string)
		}
		if strings.Contains(input, "中途撤权") {
			cat, e := a.AccessCatalog()
			if e != nil {
				t.Error(e)
				return
			}
			cat.Draft.Bindings = nil
			preview, e := a.PreviewAccess(cat.Draft)
			if e != nil {
				t.Error(e)
				return
			}
			if e = a.ConfirmAccess(preview.Token); e != nil {
				t.Error(e)
				return
			}
		}
		if strings.Contains(fmt.Sprint(req.Messages), "NEVER_") || strings.Contains(input, "ONLY_SELECTED") != strings.Contains(input, "复查") {
			t.Error("source isolation")
		}
		step := (len(req.Messages) - 2) / 2
		delta := map[string]any{"role": "assistant", "content": "请核对资料"}
		if strings.Contains(input, thirdQuestion) && strings.Contains(input, todayEmployment) && strings.Contains(input, "本人为林某") {
			delta["content"] = "林某，研发办公室，技术管培生"
		}
		finish := "stop"
		if !personal && step < 2 && !strings.Contains(input, "复查") {
			name, args := "codesk_search", `{"query":"甲公司"}`
			if step == 1 {
				name, args = "codesk_stage", grounded(firstStage, interviewFacts())
				if strings.Contains(input, "岗位是") {
					args = *suggestion.Load()
				}
				if strings.Contains(input, "错误") {
					args = `{"item":{"unknown":1}}`
				}
			}
			finish = "tool_calls"
			delete(delta, "content")
			delta["tool_calls"] = []any{map[string]any{"index": 0, "id": fmt.Sprint("call", step), "type": "function", "function": map[string]any{"name": name, "arguments": args}}}
		}
		if personal && step == 0 {
			var in struct {
				Question string
				Context  []ChatExcerpt
			}
			if wantTools > 0 {
				if e := json.Unmarshal([]byte(req.Messages[1].Content.([]any)[0].(map[string]any)["text"].(string)), &in); e != nil {
					t.Error(e)
				}
			}
			args := ""
			switch in.Question {
			case "本人为林某":
				args = `{"item":{"identity":{"action":"introduce","name":"林某"}}}`
			case "我的姓名更正为周某":
				args = `{"item":{"identity":{"action":"correct","name":"周某"}}}`
			case thirdQuestion:
				if len(in.Context) == 0 {
					args = `{"item":{"lookup":{"purpose":"private","scope":"profile"}}}`
				}
			}
			if args != "" {
				finish = "tool_calls"
				delete(delta, "content")
				delta["tool_calls"] = []any{map[string]any{"index": 0, "id": "choice", "type": "function", "function": map[string]any{"name": "codesk_stage", "arguments": args}}}
			}
		}
		data, err := json.Marshal(delta)
		if err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":%s,\"finish_reason\":\"%s\"}],\"usage\":{\"prompt_tokens\":900,\"completion_tokens\":120,\"total_tokens\":1020}}\n\ndata: [DONE]\n\n", data, finish)
	}))
	defer api.Close()
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", Model: "fixture", BaseURL: api.URL, APIKey: "fixture-key"})
	must(t, e)
	a.chatClock = func() time.Time { return time.Date(2026, 12, 13, 12, 0, 0, 0, time.FixedZone("CST", 8*3600)) }
	makeReq := func(id, text string) ChatRequest {
		cat, e := a.AccessCatalog()
		must(t, e)
		return ChatRequest{SessionID: h.SessionID, Task: id, Question: text, Channel: cat.Channel, Version: cat.Draft.Version, Scope: "private", Model: "fixture", BaseURL: api.URL}
	}
	send := func(q ChatRequest) (ChatAnswer, error) {
		token, e := a.PreviewChat(q)
		if e != nil {
			return ChatAnswer{}, e
		}
		q.Token, q.Confirmed = token, true
		return a.Chat(q)
	}
	if finalText == todayEmployment {
		verifyThreeQuestions(t, a, s, makeReq, requests)
		return
	}
	q := makeReq("bad", "错误格式")
	if _, e = send(q); !errors.Is(e, errProposal) {
		t.Fatal("format", e)
	}
	if status, e := a.ChatStatus("bad"); e != nil || status != "failed" {
		t.Fatal(status, e)
	}
	if finalText == secondTurn {
		t.Run("keep_reply", func(t *testing.T) {
			evidence, e := s.SaveDocument(DocumentDraft{Title: "合成重试", Markdown: "原始证据\n\n错误格式重试 NEVER_OMITTED\n\n错误格式重试 NEVER_NEW"})
			must(t, e)
			catalog, e := a.AccessCatalog()
			must(t, e)
			catalog.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: evidence.Ref.ID, Revision: evidence.Ref.Revision}, AI: "models", Models: []string{catalog.Channel}}}
			preview, e := a.PreviewAccess(catalog.Draft)
			must(t, e)
			must(t, a.ConfirmAccess(preview.Token))
			before := jobRows(t, s)
			q := makeReq("bad-keep", "错误格式重试")
			part := func(index string) access.Ref {
				return access.Ref{Kind: "paragraph", ID: evidence.Ref.ID, Revision: evidence.Ref.Revision, Part: index}
			}
			q.ManualOnly = true
			q.Sources = []access.Ref{part("1")}
			q.Excluded = []access.Ref{part("2")}
			must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "user-review", Task: q.Task, Sender: "user", Text: q.Question}))
			plan, err := a.PlanChat(q)
			must(t, err)
			q = plan.Request
			q.Confirmed = true
			answer, err := a.Chat(q)
			must(t, err)
			if !answer.RetryReview || answer.ReviewNote == "" || answer.Text != "请核对资料" || answer.Batch != nil || jobRows(t, s) != before {
				t.Fatal(answer)
			}
			status, err := a.ChatStatus(q.Task)
			must(t, err)
			if status != "completed" {
				t.Fatal(status)
			}
			must(t, a.AppendChatMessage(h.SessionID, ChatMessage{ID: "answer-review", Task: q.Task, Sender: "assistant", Text: answer.Text}))
			history, e := a.GetChatHistory()
			must(t, e)
			receipt, e := a.ChatReviewStatus(q.Task)
			must(t, e)
			if receipt.State != "retry" || receipt.NextTask != "" {
				t.Fatal(receipt)
			}
			retry := makeReq("review-retry", q.Question)
			retry.ReviewOf = q.Task
			n := calls.Load()
			tampered := retry
			tampered.Sources = []access.Ref{part("3")}
			if _, err = a.PlanChat(tampered); !errors.Is(err, ErrConflict) {
				t.Fatal("added source", err)
			}
			tampered = retry
			tampered.Excluded = []access.Ref{part("3")}
			if _, err = a.PlanChat(tampered); !errors.Is(err, ErrConflict) {
				t.Fatal("changed exclusion", err)
			}
			plan, err = a.PlanChat(retry)
			must(t, err)
			if !slices.Equal(plan.Parts, []string{"原始证据"}) || !slices.Equal(plan.Request.Sources, q.Sources) || !slices.Equal(plan.Request.Excluded, q.Excluded) || !plan.Request.ManualOnly || calls.Load() != n {
				t.Fatal("automatic retry or lost exclusions")
			}
			plan.Request.Confirmed = true
			answer, err = a.Chat(plan.Request)
			must(t, err)
			if answer.Text != "请核对资料" || !answer.RetryReview || jobRows(t, s) != before {
				t.Fatal("repeated answer", answer)
			}
			after, e := a.GetChatHistory()
			must(t, e)
			if !slices.Equal(history.Messages, after.Messages) {
				t.Fatal("duplicate bubble")
			}
			receipt, e = a.ChatReviewStatus(q.Task)
			must(t, e)
			if receipt.State != "continued" || receipt.NextTask != retry.Task {
				t.Fatal("missing retry receipt", receipt)
			}
			retry.Task = "second-retry"
			if _, err = a.PlanChat(retry); !errors.Is(err, ErrConflict) {
				t.Fatal("reused retry", err)
			}
		})
	}
	var original interviewSnapshot
	for j, text := range []string{firstTurn, finalText} {
		if j == 1 {
			// Reject conflicting model output before offering any review, then
			// allow a corrected proposal for the same utterance in this session.
			type rejection struct{ name, question, stage string }
			cases := []rejection{
				{"wrong_actor", fromTomorrow, strings.Replace(secondStage, "本人", "张某", 1)},
				{"wrong_event_date", secondTurn, jobEvent("2025-12-14T00:00:00+08:00")},
				{"folded_team", secondTurn, foldedJob()},
				{"comma_actor", commaTurn, strings.Replace(secondStage, "本人", "张某", 1)},
				{"missing_date", undatedTurn, strings.Replace(secondStage, "2026-12-14T00:00:00+08:00", forgedDate, 1)},
				{"position_date", undatedTurn, strings.Replace(jobClaims(undated(secondStage)), `"predicate":"position"`, `"predicate":"position","validFrom":"`+forgedDate+`"`, 1)},
				{"works_at_date", undatedTurn, strings.Replace(jobClaims(undated(secondStage)), `"predicate":"works_at"`, `"predicate":"works_at","validFrom":"`+forgedDate+`"`, 1)},
				{"event_date", undatedTurn, undated(jobEvent(forgedDate))},
			}
			if wantItems == 2 {
				cases = []rejection{
					{"arrive", undatedTurn, standaloneEvent("到岗", forgedDate)},
					{"onboard", undatedTurn, standaloneEvent("入职", forgedDate)},
					{"arrive_explicit", secondTurn, standaloneEvent("到岗", forgedDate)},
					{"event_only", secondTurn, standaloneEvent("工作记录", forgedDate)},
					{"wrong_local_day", secondTurn, standaloneEvent("工作记录", "2026-12-13T15:59:59Z")},
					{"bare_exchange", secondTurn, `{"item":{"items":[{"id":"e","kind":"exchange","title":"记录","occurredAt":"2020-01-01T00:00:00+08:00"}]}}`},
				}
			}
			if finalText == commaTurn {
				cases = append(cases,
					rejection{"wrong_without_date", commaTurn, strings.Replace(standaloneEvent("入职", ""), "本人", "张某", 1)},
					rejection{"neutral_wrong", commaTurn, actorStage(wantItems != 2, []string{"@other"}, "")},
					rejection{"neutral_mixed", commaTurn, actorStage(wantItems != 2, []string{"@p", "@other"}, "")},
				)
			}
			if finalText == orgTurn {
				original = interviewGraph(t, s)
				refs := []string{"@p"}
				if strings.Contains(standard, `"participants":[]`) {
					refs = []string{}
				}
				other := strings.NewReplacer(`"o"`, `"other"`, "甲公司", "乙公司").Replace(companyDraft)
				folded := strings.Replace(companyDraft, "甲公司", "甲公司的研发办公室", 1)
				for _, draft := range []struct{ name, items string }{
					{"folded", folded},
					{"wrong_parent", companyDraft + other + strings.Replace(teamDraft, "@o", "@other", 1)},
					{"extra_company", companyDraft + teamDraft + other},
					{"extra_team", companyDraft + teamDraft + strings.NewReplacer(`"d"`, `"extra"`, "研发办公室", "办公室").Replace(teamDraft)},
					{"partial_company", strings.Replace(companyDraft, "甲公司", "公司", 1)},
					{"team_as_company", strings.Replace(companyDraft, "甲公司", "研发办公室", 1)},
					{"company_as_team", companyDraft + strings.Replace(teamDraft, "研发办公室", "甲公司", 1)},
				} {
					cases = append(cases, rejection{draft.name, orgTurn, workplaceEvent(refs, draft.items)})
				}
			}
			for _, tc := range cases {
				if tc.question != finalText && !(tc.question == fromTomorrow && finalText == secondTurn) {
					continue
				}
				t.Run(tc.name, func(t *testing.T) {
					before := jobRows(t, s)
					stage := grounded(tc.stage, basis)
					suggestion.Store(&stage)
					answer, err := send(makeReq(tc.name, tc.question))
					if !errors.Is(err, errClarify) || answer.Batch != nil {
						t.Fatalf("expected clarification without review, got %v", err)
					}
					batches, err := s.BatchesByTask(tc.name)
					must(t, err)
					status, err := a.ChatStatus(tc.name)
					must(t, err)
					assertParticipants(t, s, firstTurn, "张某")
					assertParticipants(t, s, tc.question, "")
					if original.company != "" && interviewGraph(t, s) != original {
						t.Fatal("changed interview graph")
					}
					if after := jobRows(t, s); after != before {
						t.Fatalf("rejected turn changed rows: %v -> %v", before, after)
					}
					if len(batches) != 0 || status != "failed" {
						t.Fatalf("unexpected receipts: %d %s", len(batches), status)
					}
				})
			}
			suggestion.Store(&standard)
		}
		q = makeReq(fmt.Sprint("turn", j), text)
		answer, e := send(q)
		must(t, e)
		want := 5
		if j == 1 {
			want = wantItems
		}
		if answer.Batch == nil || len(answer.Batch.Items) != want || answer.Batch.State != "pending" {
			t.Fatal("missing review", answer)
		}
		n := calls.Load()
		if _, e = send(q); !errors.Is(e, ErrConflict) || calls.Load() != n {
			t.Fatal("replay", e)
		}
		b := reviewCapture(t, s, *answer.Batch, "apply")
		if b.State != "applied" {
			t.Fatal(b.State)
		}
		if state, e := a.ChatStatus(q.Task); e != nil || state != "completed" {
			t.Fatal(state, e)
		}
	}
	assertParticipants(t, s, firstTurn, "张某")
	if finalText == orgTurn {
		names := "本人"
		if strings.Contains(standard, `"participants":[]`) {
			names = ""
		}
		assertParticipants(t, s, finalText, names)
		var ok bool
		must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM entity WHERE kind='organization')=1
 AND (SELECT count(*) FROM entity WHERE kind='team')=1
 AND EXISTS(SELECT 1 FROM entity d JOIN entity o ON o.id=d.organization_id
 WHERE d.kind='team' AND d.name='研发办公室' AND o.kind='organization' AND o.id=? AND d.deleted=0)
 AND (SELECT count(*) FROM entity_affiliation)=1
 AND (SELECT count(*) FROM exchange WHERE body=? AND deleted=0)=1`, original.company, finalText).Scan(&ok))
		if !ok || interviewGraph(t, s) != original {
			t.Fatal("wrong organization or changed interview")
		}
		return
	}
	assertParticipants(t, s, finalText, "本人")
	if wantItems == 2 {
		want := ""
		if finalText == secondTurn {
			want = "2026-12-13T16:00:00.000000000Z"
		}
		var ok bool
		must(t, s.db.QueryRow(`SELECT
      (SELECT count(*) FROM exchange WHERE deleted=0)=2
      AND EXISTS(SELECT 1 FROM exchange WHERE deleted=0 AND body=? AND occurred_at=?)
      AND EXISTS(SELECT 1 FROM exchange WHERE deleted=0 AND body=? AND datetime(occurred_at)='2026-12-02 16:00:00')
      AND (SELECT count(*) FROM entity_affiliation)=1
      AND (SELECT count(*) FROM claim WHERE deleted=0)=2`, finalText, want, firstTurn).Scan(&ok))
		if !ok {
			t.Fatal("wrong corrected event or changed interview")
		}
		return
	}
	if finalText != secondTurn {
		from := "2026-12-13 16:00:00"
		if finalText == undatedTurn {
			from = ""
		}
		var ok bool
		must(t, s.db.QueryRow(`SELECT
 (SELECT count(*) FROM entity_affiliation a JOIN entity p ON p.id=a.entity_id JOIN entity d ON d.id=a.department_id
 JOIN entity o ON o.id=a.organization_id AND o.id=d.organization_id
 WHERE p.name='本人' AND d.name='研发办公室' AND o.name='甲公司' AND a.title='技术管培生' AND coalesce(datetime(a.valid_from),a.valid_from)=?1)=1
 AND (SELECT count(*) FROM claim c JOIN entity p ON c.subject_id=p.id WHERE p.name='本人' AND c.predicate IN ('position','works_at') AND coalesce(datetime(c.valid_from),c.valid_from)=?1 AND c.deleted=0)=2
 AND EXISTS(SELECT 1 FROM exchange WHERE body=?2 AND occurred_at='' AND deleted=0)
 AND EXISTS(SELECT 1 FROM exchange WHERE body=?3 AND datetime(occurred_at)='2026-12-02 16:00:00' AND deleted=0)`, from, finalText, firstTurn).Scan(&ok))
		if !ok {
			t.Fatal("correction lost facts")
		}
		return
	}
	assertEmployment(t, s)
	t.Run("personal_candidate", func(t *testing.T) { personalCandidate(t, a, s) })
	repeated, e := send(makeReq("duplicate", secondTurn))
	must(t, e)
	if repeated.Batch != nil || !strings.Contains(repeated.ReviewNote, "已有") || repeated.Text != "请核对资料" {
		t.Fatal("duplicate proposal")
	}
	q = makeReq("third", "复查")
	r := access.Ref{Kind: "paragraph", ID: doc.Ref.ID, Revision: doc.Ref.Revision, Part: "1"}
	q.Sources = []access.Ref{r}
	n := calls.Load()
	if _, e = send(q); !errors.Is(e, access.ErrRestricted) || calls.Load() != n {
		t.Fatal("ungranted", e)
	}
	cat, e := a.AccessCatalog()
	must(t, e)
	cat.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: r.ID, Revision: r.Revision}, AI: "models", Models: []string{cat.Channel}}}
	view, e := a.PreviewAccess(cat.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(view.Token))
	q.Version = makeReq("third", "复查").Version
	answer, e := send(q)
	must(t, e)
	if answer.Batch != nil || answer.Text != "请核对资料" || calls.Load() != n+1 {
		t.Fatal(answer)
	}
	q.Task, q.Question = "revoke", "复查中途撤权"
	if _, e = send(q); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("inflight", e)
	}
	rows, e := s.BatchesByTask(q.Task)
	must(t, e)
	if len(rows) > 0 {
		t.Fatal("revoked result committed")
	}
	t.Run("recovery", func(t *testing.T) { testPersonalRecovery(t, a, s, makeReq, requests) })
	t.Run("mixed", func(t *testing.T) { testMixedChat(t, a, makeReq, requests) })
}

func jobRows(t *testing.T, s *Service) [6]int {
	t.Helper()
	var counts [6]int
	must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM proposal_batch),(SELECT count(*) FROM conversation_message),
 (SELECT count(*) FROM entity),(SELECT count(*) FROM entity_affiliation),(SELECT count(*) FROM claim),(SELECT count(*) FROM exchange)`).Scan(&counts[0], &counts[1], &counts[2], &counts[3], &counts[4], &counts[5]))
	return counts
}

func assertEmployment(t *testing.T, s *Service) {
	t.Helper()
	var good bool
	must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM entity WHERE kind='organization' AND deleted=0)=1
 AND (SELECT count(*) FROM entity WHERE kind='team' AND deleted=0)=1
 AND (SELECT count(*) FROM entity WHERE kind='person' AND deleted=0)=2
 AND (SELECT count(*) FROM entity_affiliation)=2
 AND EXISTS(SELECT 1 FROM entity_affiliation a JOIN entity p ON p.id=a.entity_id JOIN entity d ON d.id=a.department_id JOIN entity o ON o.id=d.organization_id AND o.id=a.organization_id
 WHERE p.name='本人' AND o.name='甲公司' AND d.name='研发办公室' AND a.title='技术管培生' AND datetime(a.valid_from)='2026-12-13 16:00:00')
 AND EXISTS(SELECT 1 FROM exchange WHERE body=? AND datetime(occurred_at)='2026-12-02 16:00:00')
 AND EXISTS(SELECT 1 FROM conversation_message WHERE body=?)`, firstTurn, secondTurn).Scan(&good))
	if !good {
		t.Fatal("lost interview, wrong identity, date or duplicate")
	}
}

func TestPrivateJobSafety(t *testing.T) {
	t.Parallel()
	withOther := strings.Replace(jobClaims(secondStage), `{"id":"e"`, `{"id":"other","kind":"entity","title":"张某","profile":{"kind":"person"}},{"id":"e"`, 1)
	wrongClaim := strings.Replace(withOther, `"subjectId":"@p"`, `"subjectId":"@other"`, 1)
	wrongEvent := strings.Replace(withOther, `"participants":["@p"]`, `"participants":["@other"]`, 1)
	for _, tc := range []struct {
		name, question, stage string
		want                  error
	}{
		{"existing", secondTurn, secondStage, nil},
		{"today correct", "我今天加入甲公司的研发办公室，岗位是技术管培生", strings.Replace(secondStage, "2026-12-14", "2026-12-13", 1), nil},
		{"explicit local day", "我现在属于甲公司的研发办公室，2026年12月14号开始上班，岗位是技术管培生", secondStage, nil},
		{"comma correct", commaTurn, jobClaims(secondStage), nil},
		{"no comma correct", fromTomorrow, jobClaims(secondStage), nil},
		{"comma claim actor", commaTurn, wrongClaim, errClarify},
		{"no comma claim actor", fromTomorrow, wrongClaim, errClarify},
		{"additional event actor", commaTurn, strings.Replace(withOther, `"participants":["@p"]`, `"participants":["@p","@other"]`, 1), errClarify},
		{"comma event actor", commaTurn, wrongEvent, errClarify},
		{"no comma event actor", fromTomorrow, wrongEvent, errClarify},
		{"unresolved subject", "张某是甲公司的CTO，明天在甲公司的研发办公室上班，岗位是技术管培生", strings.Replace(secondStage, "本人", "张某", 1), errClarify},
		{"undated", undatedTurn, jobClaims(undated(secondStage)), nil},
		{"statement punctuation", undatedTurn + "。", undated(secondStage), nil},
		{"unrelated tomorrow", undatedTurn + "，张某明天出差", secondStage, errClarify},
		{"unrelated role", "我现在属于甲公司的研发办公室，张某的岗位是技术管培生", undated(secondStage), errClarify},
		{"undated end", undatedTurn, strings.Replace(undated(secondStage), `"isCurrent"`, `"validTo":"`+forgedDate+`","isCurrent"`, 1), errClarify},
		{"undated claim end", undatedTurn, strings.Replace(jobClaims(undated(secondStage)), `"layer"`, `"validTo":"`+forgedDate+`","layer"`, 1), errClarify},
		{"from tomorrow reuse", fromTomorrow, secondStage, nil},
		{"join workplace", "我明天加入甲公司的研发办公室，岗位是技术管培生", secondStage, nil},
		{"join missing team", "我明天加入甲公司的研发办公室，岗位是技术管培生", strings.Replace(secondStage, `"departmentId":"@d",`, "", 1), errClarify},
		{"folded without separator", strings.Replace(secondTurn, "公司的", "公司", 1), strings.Replace(foldedJob(), "公司的", "公司", 1), errClarify},
		{"surplus folded company", secondTurn, strings.Replace(secondStage, `{"id":"d"`, `{"id":"other","kind":"entity","title":"甲公司的研发办公室","profile":{"kind":"organization"}},{"id":"d"`, 1), errClarify},
		{"wrong event actor", fromTomorrow, strings.NewReplacer(`{"id":"e"`, `{"id":"other","kind":"entity","title":"张某","profile":{"kind":"person"}},{"id":"e"`, `"participants":["@p"]`, `"participants":["@other"]`).Replace(secondStage), errClarify},
		{"ambiguous organization", strings.Replace(secondTurn, "甲公司", "甲公司和乙公司", 1), strings.Replace(secondStage, "甲公司", "甲公司和乙公司", 1), errClarify},
		{"unreferenced company with employment", orgTurn, strings.Replace(secondStage, `{"id":"e"`, strings.NewReplacer(`"o"`, `"extra"`, "甲公司", "乙公司").Replace(companyDraft)+`{"id":"e"`, 1), errClarify},
		{"wrong workplace", fromTomorrow, strings.Replace(secondStage, "甲公司", "公司", 1), errClarify},
		{"folded workplace", fromTomorrow, foldedJob(), errClarify},
		{"missing team in workplace", fromTomorrow, strings.Replace(secondStage, `"departmentId":"@d",`, "", 1), errClarify},
		{"wrong event local day", secondTurn, jobEvent("2026-12-13T15:59:59Z"), errClarify},
		{"correct event local day", secondTurn, jobEvent("2026-12-13T16:00:00Z"), nil},
		{"another person after subject", "我和张某说他明天在甲公司的研发办公室上班，岗位是技术管培生", secondStage, errClarify},
		{"negated affiliation", "我现在不属于甲公司的研发办公室，明天（12月14号）开始上班，岗位是技术管培生", secondStage, errClarify},
		{"multiple workplaces", secondTurn + "，我还在乙公司上班", secondStage, errClarify},
		{"contradictory roles", secondTurn + "，职位是经理", secondStage, errClarify},
		{"wrong year", secondTurn, strings.Replace(secondStage, "2026", "2027", 1), errClarify},
		{"wrong team", secondTurn, strings.Replace(secondStage, "@d", "@o", 1), errClarify},
		{"wrong actor", "张某告诉我，" + secondTurn, strings.Replace(secondStage, "本人", "张某", 1), errClarify},
		{"ambiguous company", secondTurn, secondStage, errClarify},
		{"ambiguous self", secondTurn, secondStage, errClarify},
		{"alias only", secondTurn, secondStage, errClarify},
		{"wrong department", secondTurn, strings.Replace(secondStage, `"departmentId":"@d",`, "", 1), errClarify},
		{"wrong organization", secondTurn, strings.Replace(secondStage, "甲公司", "公司", 1), errClarify},
		{"year conflict", strings.Replace(secondTurn, "12月", "2027年12月", 1), secondStage, errClarify},
		{"alias collision", secondTurn, secondStage, errClarify},
		{"interview job", "我在甲公司面试，岗位是技术管培生，研发办公室", secondStage, errClarify},
		{"bad fields", secondTurn, strings.Replace(secondStage, "departmentId", "department", 1), errProposal},
		{"missing day", strings.Replace(secondTurn, "明天", "", 1), secondStage, errClarify},
		{"inconsistent title", secondTurn, strings.Replace(secondStage, "技术管培生", "研发", 1), errClarify},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testWorkspace(t)
			org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲公司"})
			must(t, e)
			team, e := s.SaveEntity(EntityDraft{Kind: "team", Name: "研发办公室", OrganizationID: org.Ref.ID})
			must(t, e)
			selfDraft := EntityDraft{Kind: "person", Name: "本人"}
			if tc.name == "alias only" {
				selfDraft = EntityDraft{Kind: "person", Name: "张某", Aliases: []Alias{{Text: "本人"}}}
			}
			self, e := s.SaveEntity(selfDraft)
			must(t, e)
			if tc.name == "ambiguous company" {
				_, e = s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲公司"})
				must(t, e)
			}
			if tc.name == "ambiguous self" {
				_, e = s.SaveEntity(EntityDraft{Kind: "person", Name: "我"})
				must(t, e)
			}
			if tc.name == "alias collision" {
				_, e = s.SaveEntity(EntityDraft{Kind: "person", Name: "张某", Aliases: []Alias{{Text: "本人"}}})
				must(t, e)
			}
			c := conversation{s: s, question: tc.question, stamp: "2026-12-13T12:00:00+08:00", searches: []string{"甲公司"}}
			basis := hireFacts("2026-12-14", "入职")
			switch tc.name {
			case "today correct":
				basis.Day = "2026-12-13"
			case "undated", "statement punctuation", "unrelated tomorrow", "missing day":
				basis.Day = ""
			case "year conflict":
				basis.Day = "2027-12-14"
			case "unresolved subject", "unrelated role", "negated affiliation", "multiple workplaces", "contradictory roles", "ambiguous organization":
				basis.Actor = ""
			case "another person after subject":
				basis.Actor = "张某"
			case "interview job":
				basis = interviewFacts()
			}
			_, e = c.privateTool(nil)(t.Context(), "codesk_stage", json.RawMessage(grounded(tc.stage, basis)))
			if e == nil {
				e = c.validatePrivate()
			}
			if e == nil {
				e = s.transaction(func(tx *sql.Tx) error { return c.submit(tx, "test") })
			}
			if !errors.Is(e, tc.want) {
				t.Fatalf("got %v, want %v", e, tc.want)
			}
			if tc.want == nil {
				b := reviewCapture(t, s, *c.result.Batch, "apply")
				if b.State != "applied" || b.Items[0].Target != org.Ref.ID || b.Items[1].Target != team.Ref.ID || b.Items[2].Target != self.Ref.ID {
					t.Fatal("wrong reuse")
				}
				if tc.name == "undated" {
					var ok bool
					must(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM entity_affiliation WHERE entity_id=? AND valid_from='' AND valid_to='')=1
 AND (SELECT count(*) FROM claim WHERE subject_id=? AND valid_from='' AND valid_to='')=2
 AND (SELECT count(*) FROM exchange WHERE occurred_at='')=1`, self.Ref.ID, self.Ref.ID).Scan(&ok))
					if !ok {
						t.Fatal("undated facts gained dates")
					}
				}
				b = reviewCapture(t, s, b, "revert")
				if b.State != "reverted" {
					t.Fatal(b.State)
				}
			}
		})
	}
}

func TestPreviewInvalidationAndApproval(t *testing.T) {
	t.Parallel()
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "fixture-key"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	q := ChatRequest{Scope: "private", Task: "x", Question: "测试", Model: cfg.Model, BaseURL: cfg.BaseURL, Channel: cat.Channel, Version: cat.Draft.Version, SessionID: h.SessionID}
	for _, change := range []string{"question", "expiry", "replacement", "model"} {
		copy := q
		copy.Token, e = a.PreviewChat(copy)
		must(t, e)
		copy.Confirmed = true
		switch change {
		case "question":
			copy.Question = "另一条"
		case "expiry":
			a.disclosure.chat.until = time.Now().Add(-time.Minute)
		case "replacement":
			_, e = a.PreviewChat(q)
			must(t, e)
		case "model":
			cfg.Model = "other"
			_, e = a.SetModelConfig(cfg)
			must(t, e)
		}
		if _, e = a.Chat(copy); !errors.Is(e, access.ErrRestricted) {
			t.Fatal(change, e)
		}
		if status, e := a.ChatStatus(copy.Task); e != nil || status != "missing" {
			t.Fatal(status, e)
		}
	}
	b := captureBatch(t, s, firstTurn, firstStage)
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES(?,?,?,?,?,?,?)", b.Task, "completed", q.SessionID, q.Channel, q.Version, "[]", b.ID)
	must(t, e)
	if _, e = s.ReviewBatch(Review{Operation: "apply", Action: "apply", ID: b.ID, Rev: b.Rev, Digest: b.Digest}); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("stale approval", e)
	}
	b = reviewCapture(t, s, b, "reject")
	if b.State != "rejected" {
		t.Fatal(b.State)
	}
	_, e = s.db.Exec("INSERT INTO agent_chat_receipt VALUES('lost','running',?,?,?,'[]',NULL)", q.SessionID, q.Channel, q.Version)
	must(t, e)
	if status, e := a.ChatStatus("lost"); e != nil || status != "unknown" {
		t.Fatal(status, e)
	}
}

func TestChatRevocation(t *testing.T) {
	t.Parallel()
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	cfg := ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:19100", Model: "fixture", APIKey: "fixture-key"}
	_, e = a.SetModelConfig(cfg)
	must(t, e)
	obj, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲公司", Bio: "NEVER_BIO"})
	must(t, e)
	cat, e := a.AccessCatalog()
	must(t, e)
	root := access.Ref{Kind: "entity", ID: obj.Ref.ID, Revision: 1}
	name := access.Ref{Kind: "field", ID: obj.Ref.ID, Revision: 1, Part: "name"}
	change := func(bindings []AccessBinding) {
		cat.Draft.Bindings = bindings
		p, e := a.PreviewAccess(cat.Draft)
		must(t, e)
		must(t, a.ConfirmAccess(p.Token))
		cat, e = a.AccessCatalog()
		must(t, e)
	}
	change([]AccessBinding{{Ref: root, AI: "models", Models: []string{cat.Channel}}})
	q := ChatRequest{Scope: "private", Task: "mention", Question: "查询", Model: cfg.Model, BaseURL: cfg.BaseURL, SessionID: h.SessionID, Version: cat.Draft.Version, Channel: cat.Channel, Sources: []access.Ref{name}}
	token, e := a.PreviewChat(q)
	must(t, e)
	change(nil)
	q.Confirmed, q.Token = true, token
	if _, e = a.Chat(q); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("revocation", e)
	}
	q.Confirmed, q.Token, q.Version = false, "", cat.Draft.Version
	if _, e = a.PreviewChat(q); !errors.Is(e, access.ErrRestricted) {
		t.Fatal("still permitted", e)
	}
}
func TestInterviewDates(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, text, stage string
		want              error
	}{
		{"wrong-year", firstTurn, strings.Replace(firstStage, "2026-12-03", "2027-12-03", 1), errClarify},
		{"wrong-day", firstTurn, strings.Replace(firstStage, "2026-12-03", "2026-12-14", 1), errClarify},
		{"year-given", strings.Replace(firstTurn, "12月", "2025年12月", 1), strings.Replace(firstStage, "2026-12-03", "2025-12-03", 1), nil},
		{"interviewer", firstTurn, firstStage, nil},
		{"company suffix", strings.Replace(firstTurn, "甲公司", "大甲公司", 1), firstStage, errClarify},
		{"company prefix", strings.Replace(firstTurn, "甲公司", "甲公司集团", 1), firstStage, errClarify},
		{"company prefix unlinked", strings.Replace(firstTurn, "甲公司", "甲公司集团", 1), workplaceEvent([]string{}, companyDraft), errClarify},
		{"interview-as-hire", firstTurn, strings.Replace(firstStage, "张某", "本人", 1), errClarify},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := conversation{question: tc.text, stamp: "2026-12-13T12:00:00+08:00", searches: []string{"甲公司"}}
			basis := interviewFacts()
			switch tc.name {
			case "year-given":
				basis.Day = "2025-12-03"
			case "company suffix":
				basis.Organization = "大甲公司"
			case "company prefix", "company prefix unlinked":
				basis.Organization = "甲公司集团"
			}
			_, e := c.privateTool(nil)(t.Context(), "codesk_stage", []byte(grounded(tc.stage, basis)))
			if e == nil {
				e = c.validatePrivate()
			}
			if !errors.Is(e, tc.want) {
				t.Fatalf("got %v want %v", e, tc.want)
			}
		})
	}
}

func TestPrivateEventEvidence(t *testing.T) {
	t.Parallel()
	t.Run("bare exchange", func(t *testing.T) {
		c := conversation{question: secondTurn, stamp: "2026-12-13T12:00:00+08:00", searches: []string{"甲公司"}}
		_, err := c.privateTool(nil)(t.Context(), "codesk_stage", []byte(grounded(`{"item":{"items":[{"id":"e","kind":"exchange","title":"记录","occurredAt":"2026-12-13T16:00:00Z"}]}}`, hireFacts("2026-12-14", "记录"))))
		must(t, err)
		must(t, c.validatePrivate())
		if len(c.items) != 1 || c.items[0].OccurredAt != "2026-12-13T16:00:00Z" {
			t.Fatal("lost event")
		}
	})

	for _, tc := range []struct {
		name, text, title, when string
		want                    error
	}{
		{"correct renamed", secondTurn, "工作记录", "2026-12-14T09:00:00+08:00", nil},
		{"correct onboard", secondTurn, "入职", "2026-12-14T09:00:00+08:00", nil},
		{"absent date", undatedTurn, "工作记录", "", nil},
		{"borrowed date", undatedTurn + "，张某明天出差", "到岗", "2026-12-14T00:00:00+08:00", errClarify},
		{"ambiguous events", "我在12月3号参加面试，明天开始上班", "到岗", "2026-12-03T00:00:00+08:00", errClarify},
		{"interview as onboarding", firstTurn, "入职", "2026-12-03T00:00:00+08:00", errClarify},
		{"onboarding as interview", secondTurn, "面试", "2026-12-14T00:00:00+08:00", errClarify},
		{"other event", "我在2026年12月12日参加了会议", "会议", "2026-12-12T13:00:00+08:00", nil},
		{"wrong other event", "我在2026年12月12日参加了会议", "会议", forgedDate, errClarify},
		{"no evidence", "我在公司参加了会议", "会议", forgedDate, errClarify},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := conversation{question: tc.text, stamp: "2026-12-13T12:00:00+08:00", searches: []string{"甲公司"}}
			basis := captureBasis{Actor: "本人", Event: tc.title, Day: "2026-12-14"}
			switch tc.name {
			case "other event", "wrong other event":
				basis.Day = "2026-12-12"
			case "borrowed date", "absent date", "no evidence", "ambiguous events":
				basis.Day = ""
			case "interview as onboarding":
				basis = interviewFacts()
			case "onboarding as interview":
				basis.Event = "入职"
			}
			_, err := c.privateTool(nil)(t.Context(), "codesk_stage", []byte(grounded(standaloneEvent(tc.title, tc.when), basis)))
			if err == nil {
				err = c.validatePrivate()
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
			if err == nil && (len(c.items) != 2 || c.items[1].OccurredAt != tc.when) {
				t.Fatal("lost event or changed its time")
			}
		})
	}
}

// Independent model facts, kept separate from the proposed graph so that
// altering a participant, date or role cannot also change its witness.
func grounded(stage string, b captureBasis) string {
	data, e := json.Marshal(b)
	if e != nil {
		panic(e)
	}
	return strings.Replace(stage, `"items":`, `"basis":`+string(data)+`,"items":`, 1)
}
func hireFacts(day, event string) captureBasis {
	return captureBasis{"本人", "甲公司", "研发办公室", "技术管培生", day, event}
}
func interviewFacts() captureBasis {
	return captureBasis{"张某", "甲公司", "", "CTO", "2026-12-03", "面试"}
}
