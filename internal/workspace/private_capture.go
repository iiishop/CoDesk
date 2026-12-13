package workspace

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var firstPerson = regexp.MustCompile(`(^|[，。；,;\s])(我|本人)(从|自|于|现在|目前|已经|已|是|在|属于|加入|将|明天|入职|开始|负责|担任|要|与|和|的)`)

// Keep the actor and workplace in the same clause. Time expressions
// between the subject and verb can include parentheses and a local date.
const clauseText = `[^，,。；;！？!?\n]`

var jobModifiers = regexp.MustCompile(`^(?:现在|目前|已经|已|将|要|从|自|于|明天|今天|起|开始|正式|[0-9年月日号（）()\s])*$`)
var selfJob = regexp.MustCompile(`(?:我|本人)(?:现在|目前)?(` + clauseText + `*?)(?:(?:属于|入职|加入)(` + clauseText + `*)|(?:在|到)(` + clauseText + `+?)(?:开始)?(?:任职|上班|工作)|担任|开始上班)`)
var companyUnit = regexp.MustCompile(`^(.+?(?:公司|集团|企业|银行|大学|医院))(?:的(.+)|(.+(?:办公室|部|组|中心|团队|科|处|室)))$`)
var explicitYear = regexp.MustCompile(`([0-9]{4})年`)
var explicitJob = regexp.MustCompile(`(?:岗位|职位)(?:是|为|：|:)[ ]*([^，,。；;！？]+)`)
var monthDay = regexp.MustCompile(`([0-9]{1,2})月([0-9]{1,2})[日号]`)

// Validate the graph before a proposal is persisted. The model may refer
// only to identities grounded in this turn, never an inferred previous actor.
func (c *conversation) validatePrivate() error {
	entities := map[string]*EntityDraft{}
	var me string
	var carrier *BatchItem
	jobs := selfJob.FindAllStringSubmatch(c.question, -1)
	if len(jobs) > 1 {
		return errClarify
	}
	job := len(jobs) == 1
	var workplace string
	if job {
		// A negation, another speaker or an unknown modifier cannot establish
		// a personal affiliation merely because the clause also contains 我.
		if !jobModifiers.MatchString(jobs[0][1]) {
			return errClarify
		}
		workplace = jobs[0][2] + jobs[0][3]
	}
	interview := strings.Contains(c.question, "面试") || strings.Contains(c.question, "应聘")
	for j := range c.items {
		i := &c.items[j]
		if i.Assignment != nil || !coreItem(i.Kind) || i.Target != "" || internalText.MatchString(i.Title) {
			return errProposal
		}
		if internalText.MatchString(i.Reason) {
			i.Reason = ""
		}
		if i.Source != nil {
			carrier = i
			if interview && i.OccurredAt != "" {
				if err := c.interviewDate(i.OccurredAt); err != nil {
					return err
				}
			}
		}
		if i.Kind != "entity" {
			continue
		}
		p := i.Profile
		if p == nil || len(p.Aliases) > 0 || p.Kind != "person" && len(p.Affiliations) > 0 {
			return errProposal
		}
		if job && p.Kind == "organization" && companyUnit.MatchString(normalized(p.Name)) {
			return errClarify
		}
		if p.Kind == "team" {
			if org := entities[p.OrganizationID]; org == nil || org.Kind != "organization" {
				return errClarify
			}
		} else if p.OrganizationID != "" {
			return errProposal
		}
		if p.Kind == "person" && i.Title == "本人" {
			if me != "" {
				return errClarify
			}
			me = "@" + i.ID
		}
		for k := range p.Affiliations {
			a := &p.Affiliations[k]
			if org := entities[a.OrganizationID]; org == nil || org.Kind != "organization" {
				return errClarify
			}
			if a.DepartmentID != "" {
				d := entities[a.DepartmentID]
				if d == nil || d.Kind != "team" || d.OrganizationID != a.OrganizationID {
					return errClarify
				}
			}
			if a.Title != "" && !strings.Contains(normalized(c.question), normalized(a.Title)) {
				return errClarify
			}
			if interview && !job && me == "@"+i.ID {
				return errClarify
			}
			if job {
				department := ""
				if a.DepartmentID != "" {
					department = entities[a.DepartmentID].Name
				}
				if !matchesWorkplace(workplace, entities[a.OrganizationID].Name, department) {
					return errClarify
				}
				for _, role := range explicitJob.FindAllStringSubmatch(c.question, -1) {
					if normalized(a.Title) != normalized(role[1]) {
						return errClarify
					}
				}
				if me != "@"+i.ID {
					return errClarify
				}
				if err := c.startDate(&a.ValidFrom); err != nil {
					return err
				}
				if a.ValidFrom != "" {
					i.Reason = "请核对本人任职起始日 " + a.ValidFrom[:10] + "。"
				}
			}
		}
		entities["@"+i.ID] = p
	}
	if carrier == nil {
		return errProposal
	}
	if interview && !job && me != "" {
		for _, i := range c.items {
			if i.Kind == "claim" && i.SubjectID == me && (i.Predicate == "position" || i.Predicate == "works_at") {
				return errClarify
			}
		}
	}
	if job {
		if me == "" || len(entities[me].Affiliations) != 1 {
			return errClarify
		}
		if len(carrier.Participants) > 0 && !slices.Contains(carrier.Participants, me) {
			return errClarify
		}
		// Validate the supplied event on the same local calendar as the
		// affiliation, preserving its time of day and leaving absent dates unset.
		if event := carrier.OccurredAt; event != "" {
			if !strings.Contains(c.question, "明天") && !monthDay.MatchString(c.question) {
				return errClarify
			}
			if err := c.startDate(&event); err != nil {
				return err
			}
		}
		for j := range c.items {
			i := &c.items[j]
			if i.Kind == "claim" && (i.Predicate == "position" || i.Predicate == "works_at") {
				a := entities[me].Affiliations[0]
				if i.Predicate == "position" && i.Value != a.Title || i.Predicate == "works_at" && i.ObjectID != a.OrganizationID {
					return errClarify
				}
				if i.SubjectID != me {
					return errClarify
				}
				if err := c.startDate(&i.ValidFrom); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Derive explicit boundaries from the utterance, not from the model's
// organization name. A flattened company/team would otherwise match verbatim.
func matchesWorkplace(place, organization, department string) bool {
	place, organization, department = normalized(place), normalized(organization), normalized(department)
	if place == "" {
		return true
	}
	if parts := companyUnit.FindStringSubmatch(place); parts != nil {
		return parts[1] == organization && parts[2]+parts[3] == department
	}
	if org, unit, ok := strings.Cut(place, "的"); ok {
		return org == organization && unit != "" && unit == department
	}
	return place == organization+department
}

// Absolute month/day hints must agree with each other and the local
// calendar. Relative language can supply the year across New Year's Eve.
func matchesCalendar(text string, day time.Time, requireDay, requireYear bool) bool {
	dates := monthDay.FindAllStringSubmatch(text, -1)
	years := explicitYear.FindAllStringSubmatch(text, -1)
	if requireDay && len(dates) != 1 || requireYear && len(years) != 1 {
		return false
	}
	for _, m := range dates {
		if strings.TrimLeft(m[1], "0") != strconv.Itoa(int(day.Month())) || strings.TrimLeft(m[2], "0") != strconv.Itoa(day.Day()) {
			return false
		}
	}
	for _, m := range years {
		if m[1] != strconv.Itoa(day.Year()) {
			return false
		}
	}
	return true
}

func (c *conversation) startDate(value *string) error {
	today, err := time.Parse(time.RFC3339, c.stamp)
	if err != nil {
		return errClarify
	}
	var supplied time.Time
	if *value != "" {
		supplied, err = time.Parse(time.RFC3339, *value)
		if err != nil {
			return errProposal
		}
		supplied = supplied.In(today.Location())
	}
	if !strings.Contains(c.question, "明天") {
		if monthDay.MatchString(c.question) && (supplied.IsZero() || !matchesCalendar(c.question, supplied, true, true)) {
			return errClarify
		}
		return nil
	}
	tomorrow := today.AddDate(0, 0, 1)
	if !matchesCalendar(c.question, tomorrow, false, false) || !supplied.IsZero() && supplied.Format(time.DateOnly) != tomorrow.Format(time.DateOnly) {
		return errClarify
	}
	*value = time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 0, 0, 0, 0, today.Location()).Format(time.RFC3339)
	return nil
}

// Only a past or present day in the current month is sufficiently
// anchored for review without an explicit year.
func (c *conversation) interviewDate(raw string) error {
	today, err := time.Parse(time.RFC3339, c.stamp)
	if err != nil {
		return errClarify
	}
	when, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return errProposal
	}
	when = when.In(today.Location())
	requireYear := when.Year() != today.Year() || when.Month() != today.Month() || when.Day() > today.Day() || strings.Contains(c.question, "去年")
	if !matchesCalendar(c.question, when, true, requireYear) {
		return errClarify
	}
	return nil
}
