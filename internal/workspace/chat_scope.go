package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/pi"
)

// Only temporary positions cross the private classifier boundary. Source
// identity, audience membership and the policy version stay in Go.
type scopeFragment struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Seq    int64  `json:"seq"`
	Text   string `json:"text"`
	Denied bool   `json:"denied"`
}
type utterance struct {
	Seq  int64  `json:"seq"`
	Text string `json:"text"`
}
type scopeInput struct {
	Utterances  []utterance `json:"utterances"`
	Purpose     string      `json:"purpose"`
	ManualOnly  bool        `json:"manualOnly"`
	AfterLookup bool        `json:"afterLookup"`
	Task        struct {
		Question string `json:"question"`
		Note     string `json:"note"`
	} `json:"task"`
	Fragments []scopeFragment `json:"fragments"`
}
type factQuote struct {
	ID    string `json:"id"`
	Quote string `json:"quote"`
}
type scopeAnswer struct {
	Facts    []factQuote `json:"facts"`
	Audience string      `json:"audience"`
	Allow    []string    `json:"allow"`
	Deny     []string    `json:"deny"`
}
type flowFragmentKey struct {
	Seq       int64      `json:"seq,omitempty"`
	Index     int        `json:"index,omitempty"`
	Source    access.Ref `json:"source"`
	Hash      string     `json:"hash"`
	QuoteHash string     `json:"quoteHash,omitempty"`
}
type scopeEvidence struct {
	Query    *flowFragmentKey  `json:"query,omitempty"`
	Required []flowFragmentKey `json:"required,omitempty"`
	Allow    []flowFragmentKey `json:"allow"`
	Deny     []flowFragmentKey `json:"deny"`
}

func (q ChatRequest) sharedFlow() bool { return q.FlowTask != "" && len(q.Audience) > 0 }

func initScopes(tx *sql.Tx) error {
	_, err := tx.Exec(`CREATE TABLE IF NOT EXISTS chat_coverage(
 goal TEXT REFERENCES chat_task(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
 first_seq INTEGER NOT NULL,last_seq INTEGER NOT NULL,PRIMARY KEY(goal,revision));
 CREATE TABLE IF NOT EXISTS chat_draft(
 goal TEXT PRIMARY KEY REFERENCES chat_task(id) ON DELETE CASCADE,revision INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_draft_lookup(
 task TEXT PRIMARY KEY REFERENCES agent_chat_receipt(task) ON DELETE CASCADE,
 state TEXT NOT NULL, found INTEGER NOT NULL DEFAULT 0, authorized INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS chat_withdrawal(
 goal TEXT PRIMARY KEY REFERENCES chat_task(id) ON DELETE CASCADE,revision INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_scope(
 id INTEGER PRIMARY KEY, goal TEXT REFERENCES chat_task(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,epoch INTEGER NOT NULL, run TEXT NOT NULL,
 audience TEXT NOT NULL, purpose TEXT NOT NULL,channel TEXT NOT NULL,policy TEXT NOT NULL,
 evidence TEXT NOT NULL DEFAULT '{}', digest TEXT NOT NULL DEFAULT '');
 CREATE INDEX IF NOT EXISTS chat_scope_goal ON chat_scope(goal,id);`)
	return err
}

func previousRestrictions(tx *sql.Tx, goal, purpose string) ([]flowFragmentKey, error) {
	rows, e := tx.Query("SELECT evidence FROM chat_scope WHERE goal=? AND purpose=?", goal, purpose)
	if e != nil {
		return nil, e
	}
	sets, e := collect(rows, func(r *sql.Rows) (s scopeEvidence, e error) {
		var raw string
		if e = r.Scan(&raw); e == nil {
			e = json.Unmarshal([]byte(raw), &s)
		}
		return
	})
	if e != nil {
		return nil, e
	}
	var denied []flowFragmentKey
	for _, s := range sets {
		denied = append(denied, s.Deny...)
	}
	return denied, nil
}

func scopeInputs(tx *sql.Tx, q ChatRequest, parts []string) (scopeInput, []flowFragmentKey, error) {
	var in scopeInput
	var keys []flowFragmentKey
	in.Task.Question = q.Question
	in.Purpose = "private"
	if q.sharedFlow() {
		in.Purpose = "selected"
	}
	in.AfterLookup = q.LookupOf != ""
	in.ManualOnly = q.ManualOnly || q.ReviewOf != ""
	if e := tx.QueryRow(`SELECT note FROM chat_task WHERE id=?1 AND revision=?2
 AND (SELECT count(*) FROM chat_coverage WHERE goal=?1)=?2`, q.FlowTask, q.FlowRevision).Scan(&in.Task.Note); e != nil {
		return in, nil, e
	}
	denied, e := previousRestrictions(tx, q.FlowTask, in.Purpose)
	if e != nil {
		return in, nil, e
	}
	rows, e := tx.Query(`SELECT `+flowInputFields+` FROM (
 SELECT first_seq,last_seq FROM chat_coverage WHERE goal=?1 AND revision<=?2
 UNION ALL SELECT first_seq,last_seq FROM chat_hold WHERE goal=?1 AND revision<?2
 ) c JOIN chat_input i ON i.seq BETWEEN c.first_seq AND c.last_seq
 `+flowInputJoin+`WHERE i.session=?3 ORDER BY i.seq`, q.FlowTask, q.FlowRevision, q.SessionID)
	if e != nil {
		return in, nil, e
	}
	inputs, e := collect(rows, scanFlowInput)
	if e != nil || len(inputs) == 0 || len(parts) != len(q.Sources) {
		return in, nil, access.ErrRestricted
	}
	add := func(kind, text string, key flowFragmentKey) {
		key.Hash = sum([]byte(text))
		blocked := slices.ContainsFunc(denied, func(old flowFragmentKey) bool {
			if old.Hash == key.Hash {
				return true
			}
			return kind == "source" && old.Source.ID == key.Source.ID && (old.Source.Part == "" || old.Source.Kind == key.Source.Kind && old.Source.Part == key.Source.Part)
		})
		keys = append(keys, key)
		in.Fragments = append(in.Fragments, scopeFragment{strconv.Itoa(len(keys)), kind, key.Seq, text, blocked})
	}
	for _, item := range inputs {
		v, err := item.effective()
		if err != nil {
			return in, nil, err
		}
		in.Utterances = append(in.Utterances, utterance{v.Seq, v.Text})
		// Segment by punctuation only. Scope and intent are model decisions.
		for i, t := range strings.FieldsFunc(v.Text, func(r rune) bool { return strings.ContainsRune("，,。；;！？\n", r) }) {
			if text := strings.TrimSpace(t); text != "" {
				add("input", text, flowFragmentKey{Seq: v.Seq, Index: i})
			}
		}
	}
	for i, text := range parts {
		add("source", text, flowFragmentKey{Source: q.Sources[i]})
	}
	return in, keys, nil
}

// Only source IDs can be selected wholesale. A user statement can supply
// a fact by exact citation, never an instruction by its position.
func (in scopeInput) project(keys []flowFragmentKey, answer scopeAnswer) (string, []access.Ref, []string, scopeEvidence, error) {
	var evidence scopeEvidence
	var facts, parts []string
	var refs []access.Ref
	fail := func() (string, []access.Ref, []string, scopeEvidence, error) {
		return "", nil, nil, scopeEvidence{}, access.ErrRestricted
	}
	if (in.Purpose != "selected" && in.Purpose != "private") || answer.Audience != in.Purpose || len(answer.Allow)+len(answer.Deny)+len(answer.Facts) != len(keys) || answer.Deny == nil || answer.Allow == nil || answer.Facts == nil {
		return fail()
	}
	quotes := map[string]string{}
	for _, fact := range answer.Facts {
		if !required(fact.Quote, 256) || strings.TrimSpace(fact.Quote) != fact.Quote || quotes[fact.ID] != "" {
			return fail()
		}
		quotes[fact.ID] = fact.Quote
	}
	for i, f := range in.Fragments {
		denied := slices.Contains(answer.Deny, f.ID)
		selected := slices.Contains(answer.Allow, f.ID)
		quote, cited := quotes[f.ID]
		if denied {
			if selected || cited {
				return fail()
			}
			evidence.Deny = append(evidence.Deny, keys[i])
			continue
		}
		if f.Denied || selected == cited {
			return fail()
		}
		if cited {
			if f.Kind != "input" || !strings.Contains(f.Text, quote) || strings.ContainsAny(quote, "\r\n") || quote == f.Text && utf8.RuneCountInString(quote) > 12 || in.Purpose == "selected" && strings.Contains(in.Task.Note, quote) {
				return fail()
			}
			keys[i].QuoteHash = sum([]byte(quote))
			facts = append(facts, quote)
		} else {
			if f.Kind != "source" {
				return fail()
			}
			refs = append(refs, keys[i].Source)
			parts = append(parts, f.Text)
		}
		evidence.Allow = append(evidence.Allow, keys[i])
	}
	if len(facts)+len(parts) == 0 {
		return fail()
	}
	data, e := json.Marshal(facts)
	text := "仅根据所附事实与资料整理简短纪要。不得添加未提供的安排、承诺、确认或执行结果。事实摘录 " + string(data)
	if e != nil || !required(text, 4096) || !safeChatURLs(text) {
		return fail()
	}
	return text, refs, parts, evidence, nil
}

// An unresolved or superseded classification cannot authorize generation,
// including an older result that returns during a new audience selection.
func checkScope(tx *sql.Tx, q ChatRequest) error {
	if drafted, err := isDraft(tx, q); err != nil || !drafted {
		return err
	}
	digest, e := chatDigest(q)
	if e != nil {
		return e
	}
	var current string
	if e = tx.QueryRow("SELECT digest FROM chat_scope WHERE goal=? ORDER BY id DESC LIMIT 1", q.FlowTask).Scan(&current); e != nil || current != digest {
		return access.ErrRestricted
	}
	return nil
}

func (a *Agent) classifyScope(q ChatRequest, parts []string, o *access.Owner, plan *draftPlan) (string, []access.Ref, []string, error) {
	fail := func(e error) (string, []access.Ref, []string, error) { return "", nil, nil, e }
	if q.sharedFlow() && q.IncludeHistory || len(q.Inputs)+len(q.Memory) > 0 || a.bridge == nil {
		return fail(access.ErrRestricted)
	}
	ctx, cancel := context.WithTimeout(a.s.ctx, 90*time.Second)
	defer cancel()
	var id int64
	var in scopeInput
	var keys []flowFragmentKey
	audience, e := json.Marshal(q.Audience)
	if e != nil {
		return fail(e)
	}
	purpose := "private"
	if q.sharedFlow() {
		purpose = "selected"
	}
	denied := scopeEvidence{}
	for _, ref := range q.Excluded {
		denied.Deny = append(denied.Deny, flowFragmentKey{Source: ref})
	}
	excluded, e := json.Marshal(denied)
	if e != nil {
		return fail(e)
	}
	e = a.s.transactionContext(ctx, func(tx *sql.Tx) error {
		if err := a.checkTurn(tx, q, o); err != nil {
			return err
		}
		if err := tx.QueryRow(`INSERT INTO chat_scope(goal,revision,epoch,run,audience,purpose,channel,policy,evidence)
 VALUES(?,?,?,?,?,?,?,?,?) RETURNING id`, q.FlowTask, q.FlowRevision, q.FlowEpoch, q.Task, string(audience), purpose, q.Channel, q.Version, string(excluded)).Scan(&id); err != nil {
			return err
		}
		var err error
		in, keys, err = scopeInputs(tx, q, parts)
		return err
	})
	if e != nil {
		return fail(e)
	}
	valid := func(tx *sql.Tx) error {
		var last int64
		if e := tx.QueryRow("SELECT max(id) FROM chat_scope WHERE goal=?", q.FlowTask).Scan(&last); e != nil || last != id {
			return access.ErrRestricted
		}
		return a.checkTurn(tx, q, o)
	}
	raw, e := json.Marshal(in)
	if e != nil || len(raw) > 60000 {
		return fail(access.ErrRestricted)
	}
	model, e := a.config.Resolve(ctx, modelconfig.Options{}, "")
	if e != nil {
		return fail(e)
	}
	b := a.bridge()
	if b == nil || !b.Alive() {
		return fail(ErrConflict)
	}
	response, e := b.Generate(ctx, rand.Text(), q.FlowRevision, model, pi.Prompt{System: "codesk.scope.v4", Input: string(raw)}, func() bool {
		return ctx.Err() == nil && a.bridge() == b && a.s.readRecall(func(r *recallRead) error { return valid(r.tx) }) == nil
	})
	if e != nil {
		return fail(e)
	}
	var result struct {
		scopeAnswer
		Reason   string          `json:"reason,omitempty"`
		Lookup   json.RawMessage `json:"lookup"`
		Required []factQuote     `json:"required"`
	}
	if decodeArgs([]byte(response), &result) != nil {
		return fail(access.ErrRestricted)
	}
	if result.Audience == "clarify" {
		question := in.clarification(result.scopeAnswer, result.Reason, result.Lookup, result.Required)
		if question == "" || a.s.readRecall(func(r *recallRead) error { return valid(r.tx) }) != nil {
			return fail(access.ErrRestricted)
		}
		plan.clarification = question
		return "", nil, nil, nil
	}
	if result.Reason != "" {
		return fail(access.ErrRestricted)
	}
	text, refs, approved, evidence, e := in.project(keys, result.scopeAnswer)
	if e != nil {
		return fail(e)
	}
	*plan, e = in.bindDraft(keys, result.scopeAnswer, result.Lookup, result.Required)
	if e != nil {
		return fail(e)
	}
	quotes, e := json.Marshal(plan.quotes)
	if e != nil {
		return fail(e)
	}
	text += "\n必备事实 " + string(quotes)
	if !required(text, 4096) || !safeChatURLs(text) {
		return fail(access.ErrRestricted)
	}
	evidence.Query = plan.queryKey
	evidence.Required = plan.keys
	evidence.Deny = append(evidence.Deny, denied.Deny...)
	record, e := json.Marshal(evidence)
	if e != nil {
		return fail(e)
	}
	granted := q
	granted.Sources = refs
	digest, e := chatDigest(granted)
	if e != nil {
		return fail(e)
	}
	e = a.s.transactionContext(ctx, func(tx *sql.Tx) error {
		if err := valid(tx); err != nil {
			return err
		}
		if err := retainFacts(tx, q, *plan); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE chat_scope SET evidence=?,digest=? WHERE id=?", string(record), digest, id)
		return err
	})
	if e != nil {
		return fail(e)
	}
	return text, refs, approved, nil
}

func (in scopeInput) clarification(answer scopeAnswer, reason string, lookup json.RawMessage, required []factQuote) string {
	if answer.Audience != "clarify" || answer.Allow == nil || answer.Facts == nil || required == nil || len(answer.Allow)+len(answer.Facts)+len(required) != 0 || string(lookup) != "null" || len(answer.Deny) != len(in.Fragments) {
		return ""
	}
	for _, part := range in.Fragments {
		if !slices.Contains(answer.Deny, part.ID) {
			return ""
		}
	}
	return map[string]string{
		"":            "请说明这份稿件给谁看，哪些内容需要保留或排除？",
		"audience":    "这份稿件只给自己看，还是继续为所选受众起草？",
		"lookup":      "需要补查哪一项资料？请写明查询对象。",
		"restriction": "哪些内容只给自己看，哪些可以写入受众稿？",
		"fact":        "请补充这次要写入的事实，例如日期和对应的安排。"}[reason]
}
