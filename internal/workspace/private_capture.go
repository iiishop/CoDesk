package workspace

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

var firstPerson = regexp.MustCompile(`(^|[，。；,;\s])(我|本人)(现在|目前|已经|已|是|在|属于|加入|将|明天|入职|开始|负责|担任|要|与|和|的)`)
var selfJob = regexp.MustCompile(`(我|本人)(现在|目前|已经|已|将|明天|要)*(属于|入职|加入|担任|开始上班|在.+(任职|上班|工作))`)
var belongsTo = regexp.MustCompile(`(?:我|本人)(?:现在|目前|已经|已)?属于([^，,。；;！？]+)`)
var explicitYear = regexp.MustCompile(`([0-9]{4})年`)
var explicitJob = regexp.MustCompile(`(?:岗位|职位)(?:是|为|：|:)[ ]*([^，,。；;！？]+)`)
var monthDay = regexp.MustCompile(`([0-9]{1,2})月([0-9]{1,2})[日号]`)

// Validate the graph before a proposal is persisted. The model may refer
// only to identities grounded in this turn, never an inferred previous actor.
func (c *conversation) validatePrivate() error {
	entities := map[string]*EntityDraft{}
	var me string
	carrier := false
	job := selfJob.MatchString(c.question)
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
			carrier = true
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
				if m := belongsTo.FindStringSubmatch(c.question); m != nil {
					name := entities[a.OrganizationID].Name
					if a.DepartmentID != "" {
						department := entities[a.DepartmentID].Name
						if normalized(m[1]) != normalized(name+"的"+department) && normalized(m[1]) != normalized(name+department) {
							return errClarify
						}
					} else if normalized(m[1]) != normalized(name) {
						return errClarify
					}
				}
				if m := explicitJob.FindStringSubmatch(c.question); m != nil && normalized(a.Title) != normalized(m[1]) {
					return errClarify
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
	if !carrier {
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
