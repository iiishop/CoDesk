package workspace

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	// Parse the request head without interpreting the text to be saved.
	courtesy             = regexp.MustCompile(`^((请|麻烦|劳烦)(你|您)?|能不能|能否|可否|可以|能|帮我|替我|为我|给我)[ \t]*`)
	lookup               = regexp.MustCompile(`^(查|搜|检索|找一下|看看|解释|问)`)
	saveCommand          = regexp.MustCompile(`^(?:(?:把|将).+?)?(?:(存成文档|写篇复盘|记成笔记|新建文档|保存为文档|记笔记)|(记一条交流|记进时间线|记为交流|记成交流))`)
	structured           = regexp.MustCompile(`(?m)^\s*(#{1,6} |[-*+] |[0-9]+[.、] |\|.*\|)|逐字稿|专题复盘|方案笔记`)
	quotedText           = regexp.MustCompile("“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|\"[^\"]*\"|`[^`]*`")
	sentences            = regexp.MustCompile(`[^。！？!?；;.\n]+[。！？!?；;.]?`)
	inquiry              = regexp.MustCompile(`(?i)怎么|什么|哪些|如何|为什么|谁是|是谁|是否|能否|可否|能不能|[？?]$|[吗呢]$|^(请问|谁|哪里|何时|你好$|谢谢$|who |what |how |where |when )`)
	mentionOnly          = regexp.MustCompile(`^(?:(?:以下|下面)(?:是|为)?)?(例如|示例|举例|例子|比如|引用|引文|假设|假如|示范|指令是|命令是|不要|不用|无需|别|不想|禁止|>)|^□(这条指令|这个指令|这个命令|只是|仅是)`)
	embeddedQuestion     = regexp.MustCompile(`(决定|确定|约定|讨论|明确|记录|解决)了(是否|如何|怎么|哪些|什么)`)
	factBeforeQuestion   = regexp.MustCompile(`改到|定在|改任|担任|确认|决定|承诺|答应|负责|入职|离职|完成|[^为]了`)
	followUp             = regexp.MustCompile(`请问|怎么|什么|如何|为什么|哪些|下一步|下一轮|接下来`)
	confirmationQuestion = regexp.MustCompile(`[，,]\s*(这|那)?(是吗|是真的吗|对吗|对不对|没错吧|是否属实|属实吗|真的吗|是不是)`)
)

func requestHead(s string) string {
	for {
		prefix := courtesy.FindString(s)
		if prefix == "" {
			return s
		}
		s = strings.TrimLeft(s[len(prefix):], " ，,")
	}
}

// The same parse is reused for every tool call in this turn. Keep the raw
// source for provenance. Only assertions may establish or retract promises.
type captureIntent struct {
	raw        string
	carrier    string
	assertions []string
}

var (
	paragraphs = regexp.MustCompile(`\n[ \t\r]*\n`)
	factHeader = regexp.MustCompile(`^(?:事实|实际情况|真实情况|实际发生|补充事实|新事实|事实记录)\s*[：:]`)
	usage      = regexp.MustCompile(`^(?:的(?:用法|方法|含义|步骤|操作|功能)|是什么|是什么意思|(?:怎么|如何)(?:用|使用|操作)|有何|能否|是否可以|需要什么|可以吗|吗|[?？])`)
)

// Match the command, not the end of its operand. A clear separator permits
// arbitrary text, including a question about the command itself.
func requestedCarrier(s string) (kind, body string) {
	cmd := requestHead(s)
	m := saveCommand.FindStringSubmatch(cmd)
	if m == nil {
		return "", s
	}
	tail := strings.TrimSpace(cmd[len(m[0]):])
	if cmd != s && strings.Trim(tail, "吗呢？? ") == "" {
		tail = ""
	}
	if usage.MatchString(tail) || (cmd == s && inquiry.MatchString(tail) && !strings.HasPrefix(tail, "：") && !strings.HasPrefix(tail, ":")) {
		return "", ""
	}
	kind = "document"
	if m[2] != "" {
		kind = "exchange"
	}
	return kind, strings.TrimLeft(tail, "：: ")
}

func classifyCapture(text string) captureIntent {
	intent := captureIntent{raw: text}
	masked := quotedText.ReplaceAllString(text, "□")
	for _, paragraph := range paragraphs.Split(masked, -1) {
		var excluded bool
		for _, sentence := range sentences.FindAllString(paragraph, -1) {
			// A plain lookup ends at a sentence boundary. A labelled block (or
			// an unfinished request continued on another line) persists until
			// a fact header or paragraph break.
			terminated := strings.ContainsAny(sentence, "。！？!?；;.")
			sentence = strings.TrimRight(sentence, "。！!；;.")
			var parts []string
			for _, part := range strings.FieldsFunc(sentence, func(r rune) bool { return r == '，' || r == ',' }) {
				part = strings.TrimSpace(part)
				if heading := factHeader.FindString(part); heading != "" {
					excluded = false
					part = strings.TrimSpace(part[len(heading):])
				}
				if excluded || part == "" {
					continue
				}
				kind, body := requestedCarrier(part)
				if kind != "" && intent.carrier == "" {
					intent.carrier = kind
				}
				head := requestHead(body)
				if strings.Trim(head, "□ ，,：:") == "" {
					continue
				}
				if mentionOnly.MatchString(head) || lookup.MatchString(head) {
					if !terminated || strings.ContainsAny(head, "：:") {
						excluded = true
						continue
					}
					break
				}
				parts = append(parts, body)
			}
			intent.addStatement(parts)
		}
	}
	if intent.carrier == "" && len(intent.assertions) > 0 {
		intent.carrier = "exchange"
		n := utf8.RuneCountInString(text)
		if structured.MatchString(text) || n > 350 || n > 300 && strings.Contains(text, "\n") {
			intent.carrier = "document"
		}
	}
	return intent
}

func (intent *captureIntent) addStatement(parts []string) {
	if len(parts) == 0 {
		return
	}
	statement := strings.Join(parts, "，")
	if confirmationQuestion.MatchString(statement) {
		return
	}
	if j := len(parts) - 1; j > 0 && followUp.MatchString(parts[j]) && factBeforeQuestion.MatchString(strings.Join(parts[:j], "，")) {
		parts = parts[:j]
		statement = strings.Join(parts, "，")
	}
	if !inquiry.MatchString(embeddedQuestion.ReplaceAllString(statement, "${1}了")) {
		intent.assertions = append(intent.assertions, parts...)
	}
}

const withdrawalVerb = `(?:撤回|收回|取消|撤销|否认|作废|反悔|作罢)`

var (
	promiseVerb = regexp.MustCompile(`(?i)承诺|答应|约定|保证|将会|负责|\b(?:will|promised?)\b`)
	conditional = regexp.MustCompile(`(?i)^(如果|假如|假设|若|倘若|假定|if )`)
	transition  = regexp.MustCompile(`^(但|不过|然而|随后|后来|之后|后|接着|随即|又|已经|已|最终|还是|他|她)+`)
	withdraw    = regexp.MustCompile(`^` + withdrawalVerb + `(了)?((这一|这项|该|这个|之前的|上述|刚才的)?(承诺|约定|决定|待办|此事))?$`)
	uncertain   = regexp.MustCompile(`(?i)` + withdrawalVerb + `|否定|拒绝|没|未|不|无须|无需|可能|也许|打算|考虑|假如|如果|假设|建议|希望|要求|据说|听说|声称|待确认|并非|传言|似乎|或许|据称|请他|要是|否决|假定|\b(?:not|never|denied|might|if|maybe)\b`)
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

// An omitted object refers only to the immediately preceding action. A
// different named speaker or object cannot withdraw this candidate.
func withdrawsPrevious(part, from string) bool {
	part = transition.ReplaceAllString(part, "")
	part = strings.TrimPrefix(part, from)
	return withdraw.MatchString(transition.ReplaceAllString(part, ""))
}

// Read every clause in order, including ones without a copy of the action.
// Only a new affirmative statement of this same promise can reinstate it.
func (c *conversation) supportsCommitment(i BatchItem) bool {
	from, to := c.partyName(i.PromisorID), c.partyName(i.PromiseeID)
	if from == "" || to == "" || from == to || !strings.Contains(c.capture.raw, i.Body) {
		return false
	}
	supported, adjacent, conditionalNext := false, false, false
	for _, part := range c.capture.assertions {
		last := adjacent
		adjacent = false
		hypothetical := conditionalNext
		conditionalNext = conditional.MatchString(part)
		if last && (withdrawsPrevious(part, from) || confirmationQuestion.MatchString(","+part)) {
			supported = false
			continue
		}
		if hypothetical || conditionalNext {
			continue
		}
		if !strings.Contains(part, i.Body) {
			continue
		}
		if uncertain.MatchString(part) {
			if strings.Contains(part, from) {
				supported = false
			}
			continue
		}
		if matchesPromise(part, from, to, i.Body) {
			supported, adjacent = true, true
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
	for _, modifier := range []string{"已经", "已", "重新", "再次", "再度", "明确"} {
		subject = strings.TrimSuffix(subject, modifier)
	}
	// When the recipient precedes the verb, do not mistake it for the speaker.
	addressed := strings.HasSuffix(subject, from+"向"+to) || strings.HasSuffix(subject, from+"对"+to)
	if strings.HasSuffix(subject, "向"+from) || strings.HasSuffix(subject, "对"+from) || strings.HasSuffix(subject, "给"+from) {
		return false
	}
	delivered := strings.Contains(action, "给"+to) || strings.Contains(action, "向"+to) || strings.Contains(action, "to "+to)
	return addressed || strings.HasSuffix(subject, from) && delivered
}
