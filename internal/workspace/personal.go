package workspace

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// A name field has an explicit boundary. In contrast, 叫 can take both
// an object and a predicate. Never split an unmarked phrase to guess where
// the person ends and the action begins. Ask for a field declaration instead.
var introduction = regexp.MustCompile(`^(本人(?:为|叫|姓名[是为：:]?)|我叫|我的?(?:名字|姓名)(?:是|为|更正为|改为)|姓名更正为)\s*([\p{Han}]{2,4}|[a-zA-Z]{2,32})[。！!]?$`)

// In the absence of a name field, accept only marked personal designators
// (anonymized or ordinal) or an explicitly introduced name. A free-standing
// short address cannot tell us whether it is a name, a job or a service.
var personalDesignator = regexp.MustCompile(`^[\p{Han}][某甲乙丙丁戊己庚辛壬癸]$`)
var introductionHeader = regexp.MustCompile(`^(?:自我介绍|我的自我介绍)[，,：:]\s*`)

var withoutSaving = regexp.MustCompile(`[，,。；;\s]+(?:暂时|暂|先)?不(?:要|用)?(?:保存|记住|入档|存档|写入)(?:[。！!])?$`)

type introductionIntent struct {
	statementOnly bool
	name          string
	clarify       bool
}

func parseIntroduction(text string) introductionIntent {
	text = strings.TrimSpace(text)
	labelled := introductionHeader.MatchString(text)
	text = introductionHeader.ReplaceAllString(text, "")
	if suffix := withoutSaving.FindStringIndex(text); suffix != nil {
		if m := introduction.FindStringSubmatch(strings.TrimSpace(text[:suffix[0]])); m != nil {
			return introductionIntent{statementOnly: true}
		}
	}
	if inquiry.MatchString(text) || uncertain.MatchString(text) {
		return introductionIntent{}
	}
	m := introduction.FindStringSubmatch(text)
	bare := strings.HasPrefix(text, "我叫") || strings.HasPrefix(text, "本人叫")
	if m == nil {
		return introductionIntent{clarify: bare}
	}
	name := m[2]
	bare = bare || m[1] == "本人为"
	if strings.ContainsAny(name, "不没非吗呢谁叫做为是的了在和与或把让去来请他她") || strings.Contains(name, "公司") || strings.Contains(name, "工作") || name == "本人" ||
		bare && !labelled && !personalDesignator.MatchString(name) {
		return introductionIntent{clarify: true}
	}
	return introductionIntent{name: name}
}

func selfName(text string) string { return parseIntroduction(text).name }

// Separate the request to quote from the ability to resolve its subject.
// An unresolved request stays on the quotation path (no normal recall).
type quotationScope uint8

const (
	ordinaryTurn quotationScope = iota
	unresolvedQuote
	recentStatement
	recentName
	recentCorrection
)

var (
	contextualQuote = regexp.MustCompile(`重复|原文`)
	directQuote     = regexp.MustCompile(`复述|再说一遍|再讲一遍|原话|原句`)
	recentTime      = regexp.MustCompile(`刚才|刚刚|刚|上一次|上次|最近一次|最近|之前|先前|上一句|上一条`)
	speech          = regexp.MustCompile(`说|自报|提到|告诉|报过|讲过`)
	correctionTopic = regexp.MustCompile(`更正|改名|改为|纠正|修正|修改|改过`)
	nameTopic       = regexp.MustCompile(`姓名|名字|我叫|本人叫|自报|改名|叫什么`)
	currentQuestion = regexp.MustCompile(`(?:现在|目前|当前|档案|生效|已确认).*(?:叫什么|姓名|名字)|(?:姓名|名字).*(?:现在|目前|当前|生效)`)
	// Consume only words that describe the request, speaker or topic. A
	// remaining name, pronoun, date or qualifier is not implicitly "me".
	quotationWords = regexp.MustCompile(`请|麻烦|帮我|给我|一下|只|再|我|本人|叫|什么|怎么|哪句|那句|那句话|话|时|候|是|的|了|过|把|将|吗|呢|[，,。？！?!\s]`)
)

func quotationIntent(text string) quotationScope {
	text = withoutSaving.ReplaceAllString(strings.TrimSpace(text), "")
	recent := recentTime.MatchString(text)
	name := nameTopic.MatchString(text)
	correction := correctionTopic.MatchString(text)
	// Repetition or original text can also refer to records and documents.
	explicit := directQuote.MatchString(text) || contextualQuote.MatchString(text) && (recent || name)
	self := strings.Contains(text, "我") || strings.Contains(text, "本人")
	previousSpeech := strings.Contains(text, "我说过")
	if !explicit {
		if currentQuestion.MatchString(text) {
			return ordinaryTurn
		}
		asksCorrection := name && correction && strings.ContainsAny(text, "什哪？?")
		if !previousSpeech && !(recent && (speech.MatchString(text) || asksCorrection)) {
			return ordinaryTurn
		}
	}
	if !recent && !previousSpeech && !(name && self) {
		return unresolvedQuote
	}
	rest := text
	for _, words := range []*regexp.Regexp{directQuote, contextualQuote, recentTime, nameTopic, correctionTopic, speech, quotationWords} {
		rest = words.ReplaceAllString(rest, "")
	}
	if rest != "" || correction && !name {
		return unresolvedQuote
	}
	if correction {
		return recentCorrection
	}
	if name {
		return recentName
	}
	return recentStatement
}

func asksQuotation(text string) bool { return quotationIntent(text) != ordinaryTurn }

// An ambiguous related turn is a boundary, not permission to go
// looking for a more convenient earlier declaration.
func (scope quotationScope) target(body string) (match, ambiguous bool) {
	if asksQuotation(body) {
		return false, false
	}
	if scope == recentStatement {
		return true, false
	}
	correction := correctionTopic.MatchString(body)
	if scope == recentCorrection && !correction {
		return false, false
	}
	intent := parseIntroduction(body)
	if intent.name != "" || intent.statementOnly {
		return true, false
	}
	return false, intent.clarify || correction && nameTopic.MatchString(body)
}

const selfAlias = "self_name"

func (c *conversation) bindName(name string) error {
	if len(c.items) != 2 {
		return errClarify
	}
	i := &c.items[0]
	p := i.Profile
	if i.Kind != "entity" || i.Title != "本人" || p == nil || p.Kind != "person" || p.Bio != "" || len(p.Attributes)+len(p.Tags)+len(p.Contacts)+len(p.Affiliations) != 0 || c.items[1].Source == nil {
		return errClarify
	}
	p.Aliases = []Alias{{Text: name, Scope: selfAlias, Source: "chat"}}
	i.Reason = "请核对本人姓名「" + name + "」。确认后沿用本人档案，保留原任职及来源。"
	return nil
}

// For an explicit self introduction the host supplies the two review rows.
// Ignore model-supplied targets, aliases, roles and other profile fields.
func (c *conversation) proposeName() error {
	c.items = nil
	c.searches = []string{"本人"}
	c.capture = classifyCapture(c.question)
	if c.capture.carrier != "exchange" {
		return errClarify
	}
	_, err := c.propose(BatchItem{ID: "person", Kind: "entity", Title: "本人", Profile: &EntityDraft{Kind: "person"}})
	if err != nil {
		return err
	}
	_, err = c.propose(BatchItem{ID: "statement", Kind: "exchange", Title: "本人姓名核对", Participants: []string{"@person"}})
	return err
}

// A completed chat receipt proves that a turn happened, not that a proposed
// name is current. Follow review-only retries to the original task. Check the
// exact entity written by that batch, never another person with the same name.
// The live alias is a witness only; it is never injected into model input.
type nameEvidence struct {
	current  map[string]string
	obsolete []access.Ref
}

func nameEvidenceTx(tx *sql.Tx) (out nameEvidence, err error) {
	out.current = map[string]string{}
	rows, err := tx.Query(`WITH RECURSIVE turns(task,origin) AS (
 SELECT task,task FROM agent_chat_review WHERE previous IS NULL
 UNION ALL SELECT r.task,t.origin FROM turns t JOIN agent_chat_review r ON r.previous=t.task
 )
 SELECT coalesce(t.origin,r.task),m.id,m.body,coalesce(n.alias,'')
 FROM agent_chat_receipt r JOIN conversation_message m ON m.session_id=r.batch
 LEFT JOIN turns t ON t.task=r.task
 JOIN proposal_batch b ON b.id=r.batch
 LEFT JOIN object_version v ON b.state='applied' AND v.batch=b.id AND v.kind='entity' AND v.actor='desktop'
 LEFT JOIN entity p ON p.id=v.object AND p.deleted=0 AND p.redirect_to IS NULL AND p.kind='person' AND p.name='本人'
 LEFT JOIN entity_alias n ON n.entity_id=p.id AND n.scope='self_name' AND n.source='chat'
 WHERE r.state='completed' AND (instr(m.body,'我叫') OR instr(m.body,'名') OR instr(m.body,'本人'))`)
	if err != nil {
		return out, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var task, id, body, alias string
		if err := rows.Scan(&task, &id, &body, &alias); err != nil {
			return out, err
		}
		intent := parseIntroduction(body)
		name := intent.name
		if name != "" && name == alias {
			out.current[task] = name
		} else if name != "" || intent.clarify || intent.statementOnly {
			out.obsolete = append(out.obsolete, access.Ref{Kind: "conversation_message", ID: id, Revision: 1})
		}
	}
	return out, rows.Err()
}

func asksName(q string) bool {
	return strings.Contains(q, "叫什么") || strings.Contains(q, "我的姓名") || strings.Contains(q, "我的名字") || strings.Contains(q, "我是谁")
}

// Rank first-person employment statements as user evidence only. This
// does not infer a person ID, a verified role or a new access grant.
func asksEmployment(q string) bool {
	return strings.Contains(q, "我") && (strings.Contains(q, "岗位") || strings.Contains(q, "部门") || strings.Contains(q, "任职") || strings.Contains(q, "职位"))
}

func employmentStatement(text string) bool {
	t := strings.TrimSpace(text)
	return (strings.HasPrefix(t, "我") || strings.HasPrefix(t, "本人")) &&
		!inquiry.MatchString(t) && !uncertain.MatchString(t) && !DrawingRequested(t) &&
		(strings.Contains(t, "入职") || strings.Contains(t, "任职") || strings.Contains(t, "岗位是") || strings.Contains(t, "担任"))
}

// Re-parse the immutable source before applying an old pending card. The
// digest pins the card but cannot attest that its original interpretation
// still meets the current identity policy.
func checkNameReview(tx *sql.Tx, b Batch) error {
	for _, item := range b.Items {
		if item.Profile == nil {
			continue
		}
		for _, alias := range item.Profile.Aliases {
			if alias.Scope != selfAlias {
				continue
			}
			var body string
			if err := tx.QueryRow("SELECT body FROM conversation_message WHERE session_id=?", b.ID).Scan(&body); err != nil {
				return err
			}
			if item.Title != "本人" || item.Profile.Kind != "person" || alias.Source != "chat" || alias.Text == "" || selfName(body) != alias.Text {
				return ErrConflict
			}
		}
	}
	return nil
}
