package workspace

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

// The model selects the answer. The host supplies the facts and citations,
// without interpreting the question or trying to repair generated prose.
const evidencePolicy = `
只有用户明确要求绘图才可使用 codesk_stage。查询和核实信息无需绘图。` + evidenceFormat

const evidenceFormat = `
直接回答时，按 question 的要求选择一个 JSON，原样输出，不加其他字段或说明。系统自动填写事实和对应引用，不用你写来源序号。
询问组织的数量、名称、简称或是否存在，输出 {"answer":"organizations"}。
询问人员、岗位、职务或分工，输出 {"answer":"roles"}。即使没有现任记录也选此项，系统会注明未核实。
用户明确要求既统计组织又列出人员时，输出 {"answer":"both"}。
需要用户指定哪家组织时，输出 {"answer":"clarify"}。
只回答用户问到的内容，不因资料中还有别的信息而增加回答范围。`

const unknownRoles = "现任成员和职务尚未核实。"
const unknownEvidence = "未能核实本次答复，请补充线索或重新查询。"

func roleSource(r access.Ref) bool {
	return r.Kind == "field" && strings.HasPrefix(r.Part, "affiliation/")
}

func canQuoteFact(r access.Ref) bool {
	return r.Kind != "field" || r.Part != "name" && !strings.HasPrefix(r.Part, "alias/") && !roleSource(r)
}

// A position is meaningful only in this page of raw, unannotated fragments.
// ProcessAt rechecks the version, source graph and audience before release.
type answerPage struct {
	refs  []access.Ref
	parts []string
}

func (p answerPage) quotes(positions []int) []string {
	var lines []string
	for i, n := range positions {
		if n < 1 || n > len(p.refs) || slices.Contains(positions[:i], n) || !canQuoteFact(p.refs[n-1]) {
			return nil
		}
		lines = append(lines, fmt.Sprintf("「%s」[来源%d]", p.parts[n-1], n))
	}
	return lines
}

func (p answerPage) organizations(read *recallRead, query string, expected int) ([]string, error) {
	matches, e := identities(read.tx, query, []string{"organization"}, false, factAccess{allowed: p.refs})
	if e != nil || len(matches) == 0 || len(matches) != expected {
		return nil, e
	}
	lines := []string{fmt.Sprintf("本页匹配到 %d 家组织。", len(matches))}
	for _, m := range matches {
		i, j := slices.Index(p.refs, nameRef(m.entity.Ref)), slices.Index(p.refs, m.via)
		if i < 0 || j < 0 {
			return nil, access.ErrRestricted
		}
		line := fmt.Sprintf("%s[来源%d]", p.parts[i], i+1)
		if j != i {
			line += fmt.Sprintf("（别名%s[来源%d]）", p.parts[j], j+1)
		}
		lines = append(lines, line)
	}
	return lines, nil
}

func (p answerPage) roles(s *Service, read *recallRead, query string) ([]string, error) {
	// A page may also carry manual references. Require a matching name
	// or active alias at one of this exact employment record's endpoints.
	matches, err := identities(read.tx, query, []string{"organization", "person", "team"}, false, factAccess{allowed: p.refs})
	if err != nil {
		return nil, err
	}
	anchors := map[access.Ref]bool{}
	for _, m := range matches {
		anchors[nameRef(m.entity.Ref)] = true
	}
	field := adapters()["field"]
	var lines []string
	for i, r := range p.refs {
		if !roleSource(r) {
			continue
		}
		node, e := field(s.ctx, read.tx, r)
		if e != nil {
			return nil, e
		}
		if node.Load == nil || len(node.Sources) < 2 {
			return nil, access.ErrRestricted
		}
		person, org := slices.Index(p.refs, node.Sources[0]), slices.Index(p.refs, node.Sources[1])
		if person < 0 || org < 0 || !slices.ContainsFunc(node.Sources, func(ref access.Ref) bool { return anchors[ref] }) {
			continue
		}
		title := strings.TrimPrefix(p.parts[i], "现任 · ")
		if title == "" {
			lines = append(lines, fmt.Sprintf("%s在%s任职[来源%d]，职务尚未核实。", p.parts[person], p.parts[org], i+1))
			continue
		}
		lines = append(lines, fmt.Sprintf("%s在%s现任%s[来源%d]。", p.parts[person], p.parts[org], title, i+1))
	}
	if len(lines) == 0 {
		return []string{unknownRoles}, nil
	}
	return lines, nil
}

func (s *Service) evidenceAnswer(text string, used modelLookup, page lookupPage, refs []access.Ref, parts []string) (string, error) {
	// This is a read-only display selection, never a tool call. Project only
	// the requested view. Extra generated labels, roles and prose cannot
	// enter the answer. Reject an explicit contradictory organization count.
	var choice struct {
		Count  *int   `json:"count"`
		Answer string `json:"answer"`
		// Only a quote selects source positions. For derived facts discard
		// any model bibliography and reconstruct the complete proof below.
		Sources json.RawMessage `json:"sources,omitempty"`
	}
	if json.Unmarshal([]byte(text), &choice) != nil {
		if !workPair(refs) && !slices.ContainsFunc(refs, roleSource) {
			return unknownRoles, nil
		}
		return unknownEvidence, nil
	}
	if workPair(refs) && choice.Answer != "quotes" {
		return unknownEvidence, nil
	}
	p := answerPage{refs, parts}
	var lines []string
	err := s.readRecall(func(read *recallRead) error {
		switch choice.Answer {
		case "organizations", "both", "clarify":
			if choice.Count != nil && *choice.Count != page.Organizations {
				return nil
			}
			var err error
			lines, err = p.organizations(read, used.Query, page.Organizations)
			if err != nil || len(lines) == 0 {
				return err
			}
			if choice.Answer == "clarify" {
				lines = append(lines, "请提供你指的组织全名。")
			}
		case "quotes":
			var positions []int
			if decodeArgs(choice.Sources, &positions) == nil {
				lines = p.quotes(positions)
			}
		}
		if choice.Answer == "roles" || choice.Answer == "both" {
			roles, e := p.roles(s, read, used.Query)
			if e != nil {
				return e
			}
			lines = append(lines, roles...)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if len(lines) == 0 {
		return unknownEvidence, nil
	}
	if page.incomplete() || used.Offset != 0 {
		lines = append(lines, "仅列出本页结果，尚未核实全部资料。")
	}
	return strings.Join(lines, "\n"), nil
}

// Use only the live employment bound to the proposed replacement. Neither
// other people in the lookup nor the retired field belong in the answer.
func (p answerPage) roleUpdate(d storedDrawing) string {
	if !d.Checked || len(d.Changes) != 1 || d.Changes[0].Action != "role" || len(p.refs) != len(p.parts) {
		return ""
	}
	bindings := d.Bindings
	for _, target := range d.Targets {
		if len(target.Bindings) > 0 {
			bindings = target.Bindings
			break
		}
	}
	if len(bindings) != 1 || bindings[0].Replaces == nil || bindings[0].Role == nil {
		return ""
	}
	r := bindings[0].Role
	person, org, i := slices.Index(p.refs, r.person()), slices.Index(p.refs, r.Organization), slices.Index(p.refs, r.Employment)
	if person < 0 || org < 0 || i < 0 || !roleSource(r.Employment) || r.Organization != d.Organization || r.Title == "" {
		return ""
	}
	return fmt.Sprintf("%s在%s现任%s[来源%d]。", p.parts[person], p.parts[org], r.Title, i+1)
}
