package workspace

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// Only a complete, affirmative self introduction is eligible for a local
// identity suggestion. Quoted names, questions and mixed actors stay unbound.
var introduction = regexp.MustCompile(`^(?:本人(?:为|叫|姓名[是为：:]?)|我叫|我的?(?:名字|姓名)(?:是|为|更正为|改为)|姓名更正为)\s*([\p{Han}]{2,4}|[a-zA-Z]{2,32})[。！!]?$`)

// Bare 叫 also means summon or order. Accept only a conservative name
// shape here. Explicit 姓名/名字 declarations need no surname heuristic.
var shortIntroduction = regexp.MustCompile(`^(?:[王李张刘陈杨黄赵吴周徐孙马朱胡郭何林高罗郑梁谢宋唐许韩冯邓曹彭曾肖田董潘袁蔡蒋余于杜叶程魏苏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严赖覃洪武莫孔汤向常温康施文牛樊葛邢安齐易乔伍庞颜倪庄聂章鲁岳翟殷詹申欧梅祝楚傅萧阮柳蓝柯洛凌季禹解单尉迟舒成盛穆花艾伊燕简卓景全宁关][\p{Han}]{1,2}|(?:欧阳|司马|上官|诸葛|慕容|司徒|夏侯|东方|令狐)[\p{Han}]{1,2}|[a-zA-Z]{2,32})$`)

// A surname can also identify the person being asked to act.
var actionAfterName = regexp.MustCompile(`(?:帮忙|开会|送货|过来|回去|接人|回来|出发|打车|下单)$`)

func ambiguousIntroduction(text string) bool {
	text = strings.TrimSpace(text)
	if !strings.HasPrefix(text, "我叫") && !strings.HasPrefix(text, "本人叫") {
		return false
	}
	m := introduction.FindStringSubmatch(text)
	return m != nil && !uncertain.MatchString(text) && !strings.ContainsAny(m[1], "谁吗呢") && !strings.Contains(m[1], "什么") && (!shortIntroduction.MatchString(m[1]) || actionAfterName.MatchString(m[1]))
}

func selfName(text string) string {
	m := introduction.FindStringSubmatch(strings.TrimSpace(text))
	if m == nil || ambiguousIntroduction(text) || uncertain.MatchString(text) || strings.ContainsAny(m[1], "不没非吗呢谁叫做为是的了在和与或把让去来请他她") || strings.Contains(m[1], "公司") || strings.Contains(m[1], "工作") || m[1] == "本人" || m[1] == "什么" {
		return ""
	}
	return m[1]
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
		name := selfName(body)
		if name != "" && name == alias {
			out.current[task] = name
		} else if name != "" || ambiguousIntroduction(body) {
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
