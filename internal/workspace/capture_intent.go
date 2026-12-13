package workspace

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	documentIntent       = regexp.MustCompile(`存成文档|写篇复盘|记成笔记|新建文档|保存为文档|记笔记`)
	exchangeIntent       = regexp.MustCompile(`记一条交流|记进时间线|记为交流|记成交流`)
	structured           = regexp.MustCompile(`(?m)^\s*(#{1,6} |[-*+] |[0-9]+[.、] |\|.*\|)|逐字稿|专题复盘|方案笔记`)
	quotedText           = regexp.MustCompile("“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|\"[^\"]*\"|`[^`]*`")
	sentences            = regexp.MustCompile(`[^。！？!?；;\n]+[？?]?`)
	inquiry              = regexp.MustCompile(`(?i)怎么|什么|哪些|如何|为什么|谁是|是谁|是否|能否|可否|能不能|[？?]$|[吗呢]$|^(请问|帮我查|查询|搜索|查一下|检索|请解释|解释一下|谁|哪里|何时|你好$|谢谢$|who |what |how |where |when )`)
	mentionOnly          = regexp.MustCompile(`^(例如|示例|举例|引用|指令是|命令是)|^□(这条指令|这个指令|这个命令)|^(请)?(不要|不用|无需|别把|别记|不想|禁止)`)
	embeddedQuestion     = regexp.MustCompile(`(决定|确定|约定|讨论|明确|记录|解决)了(是否|如何|怎么|哪些|什么)`)
	politeRequest        = regexp.MustCompile(`^(请|能|能否|能不能|可以|麻烦|可否)?(帮我|替我|为我)`)
	factBeforeQuestion   = regexp.MustCompile(`改到|定在|改任|担任|确认|决定|承诺|答应|负责|入职|离职|完成|[^为]了`)
	followUp             = regexp.MustCompile(`请问|怎么|什么|如何|为什么|哪些|下一步|下一轮|接下来`)
	confirmationQuestion = regexp.MustCompile(`[，,]\s*(这|那)?(是吗|是真的吗|对吗|对不对|没错吧|是否属实|属实吗|真的吗|是不是)`)
)

type captureIntent struct {
	carrier    string
	statements []string
}

// Keep the statement before a follow-up, but not a bare topic
// ("关于面试，怎么准备？") or a request to confirm the statement itself.
func statementPart(s string) string {
	if confirmationQuestion.MatchString(s) {
		return ""
	}
	if j := strings.LastIndexAny(s, "，,"); j >= 0 && followUp.MatchString(s[j:]) && factBeforeQuestion.MatchString(s[:j]) {
		return s[:j]
	}
	return s
}

// An empty carrier means answer only. A question cannot change the carrier
// selected by an instruction in another sentence.
func classifyCapture(text string) captureIntent {
	var intent captureIntent
	// Mask quotations only for classification. Preserve the source verbatim.
	for _, sentence := range sentences.FindAllString(quotedText.ReplaceAllString(text, "□"), -1) {
		s := statementPart(strings.TrimSpace(sentence))
		if strings.Trim(s, "□ ，,：:") == "" || mentionOnly.MatchString(s) {
			continue
		}
		directive := ""
		switch {
		case documentIntent.MatchString(s):
			directive = "document"
		case exchangeIntent.MatchString(s):
			directive = "exchange"
		}
		// An embedded question is the object of a reported decision.
		statement := embeddedQuestion.ReplaceAllString(s, "${1}了")
		if directive != "" && politeRequest.MatchString(s) {
			statement = strings.TrimRight(politeRequest.ReplaceAllString(statement, ""), "吗呢？?")
		}
		if inquiry.MatchString(statement) {
			continue
		}
		if directive != "" {
			intent.carrier = directive
		}
		intent.statements = append(intent.statements, s)
	}
	if intent.carrier != "" || len(intent.statements) == 0 {
		return intent
	}
	intent.carrier = "exchange"
	n := utf8.RuneCountInString(text)
	if structured.MatchString(text) || n > 350 || n > 300 && strings.Contains(text, "\n") {
		intent.carrier = "document"
	}
	return intent
}

var (
	promiseVerb = regexp.MustCompile(`(?i)承诺|答应|约定|保证|将会|负责|\b(?:will|promised?)\b`)
	conditional = regexp.MustCompile(`(?i)^(如果|假如|假设|若|倘若|假定|if )|[，,](但|可)?(后来|随后|又|已|他|她)?(否认|取消|撤回|作废|尚未确认)`)
	uncertain   = regexp.MustCompile(`(?i)否认|否定|拒绝|取消|撤回|没|未|不|无须|无需|可能|也许|打算|考虑|假如|如果|假设|建议|希望|要求|据说|听说|声称|待确认|并非|传言|似乎|或许|据称|请他|要是|反悔|作废|否决|假定|\b(?:not|never|denied|might|if|maybe)\b`)
)

func (c *conversation) partyName(id string) string {
	if strings.HasPrefix(id, "@") {
		for _, p := range c.items {
			if p.Kind == "entity" && "@"+p.ID == id {
				return p.Title
			}
		}
	} else {
		for _, h := range c.result.Evidence.Objects {
			if h.Ref.Kind == "entity" && h.Ref.ID == id {
				return h.Title
			}
		}
	}
	return ""
}

// A commitment becomes agreed at approval. Require the named subject, an
// affirmative verb, recipient and verbatim action together, never keywords
// borrowed from other clauses or retrieved material.
func (c *conversation) supportsCommitment(i BatchItem, statements []string) bool {
	from, to := c.partyName(i.PromisorID), c.partyName(i.PromiseeID)
	if from == "" || to == "" || from == to || !strings.Contains(c.question, i.Body) {
		return false
	}
	supported := false
	for _, sentence := range statements {
		for _, part := range strings.FieldsFunc(sentence, func(r rune) bool { return r == '，' || r == ',' }) {
			part = strings.TrimSpace(part)
			if !strings.Contains(part, i.Body) {
				continue
			}
			if uncertain.MatchString(part) || conditional.MatchString(sentence) {
				// A conflicting account of this same action needs clarification.
				if strings.Contains(part, from) {
					return false
				}
				continue
			}
			if matchesPromise(part, from, to, i.Body) {
				supported = true
			}
		}
	}
	return supported
}

func matchesPromise(part, from, to, body string) bool {
	verb := promiseVerb.FindStringIndex(part)
	if from == "我" && (strings.HasPrefix(part, "我会") || strings.HasPrefix(part, "我将")) {
		verb = []int{len("我"), len("我会")}
	}
	if verb == nil {
		return false
	}
	subject := strings.TrimSpace(part[:verb[0]])
	action := strings.TrimLeft(part[verb[1]:], " ：:")
	if action == "" || !strings.Contains(body, action) || strings.Contains(action, "□") {
		return false
	}
	subject = strings.TrimSuffix(strings.TrimSuffix(subject, "已经"), "已")
	// When the recipient precedes the verb, do not mistake it for the speaker.
	addressed := strings.HasSuffix(subject, from+"向"+to) || strings.HasSuffix(subject, from+"对"+to)
	if strings.HasSuffix(subject, "向"+from) || strings.HasSuffix(subject, "对"+from) || strings.HasSuffix(subject, "给"+from) {
		return false
	}
	delivered := strings.Contains(action, "给"+to) || strings.Contains(action, "向"+to) || strings.Contains(action, "to "+to)
	return addressed || strings.HasSuffix(subject, from) && delivered
}
