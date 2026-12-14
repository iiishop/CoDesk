package workspace

import (
	"regexp"
	"strings"
)

// Only a complete, affirmative self introduction is eligible for a local
// identity suggestion. Quoted names, questions and mixed actors stay unbound.
var introduction = regexp.MustCompile(`^(?:本人(?:为|叫|姓名[是为：:]?)|我叫|我的?(?:名字|姓名)(?:是|为|更正为|改为)|姓名更正为)\s*([\p{Han}]{2,4}|[a-zA-Z]{2,32})[。！!]?$`)

func selfName(text string) string {
	m := introduction.FindStringSubmatch(strings.TrimSpace(text))
	if m == nil || uncertain.MatchString(text) || strings.ContainsAny(m[1], "不没非吗呢谁叫做为是的了在和与或把让去来请他她") || strings.Contains(m[1], "公司") || strings.Contains(m[1], "工作") || m[1] == "本人" || m[1] == "什么" {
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
