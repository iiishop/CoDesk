package workspace

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var firstPerson = regexp.MustCompile(`(^|[，。；,;\s])(我|本人)(从|自|于|现在|目前|已经|已|是|在|属于|加入|将|今天|明天|入职|开始|负责|担任|要|与|和|的)`)

// Keep the actor and workplace in the same clause. Time expressions
// between the subject and verb can include parentheses and a local date.
const clauseText = `[^，,。；;！？!?\n]`

var jobModifiers = regexp.MustCompile(`^(?:现在|目前|已经|已|将|要|从|自|于|明天|今天|起|开始|正式|[0-9年月日号（）()\s])*$`)
var selfJob = regexp.MustCompile(`(?:我|本人)(?:现在|目前)?(` + clauseText + `*?)(?:(?:属于|入职|加入)(` + clauseText + `*)|(?:在|到)(` + clauseText + `+?)(?:开始)?(?:任职|上班|工作)|担任|开始上班)`)
var companyUnit = regexp.MustCompile(`^(.+?(?:公司|集团|企业|银行|大学|医院))(?:的(.+)|(.+(?:办公室|部|组|中心|团队|科|处|室)))$`)
var explicitYear = regexp.MustCompile(`([0-9]{4})年`)
var explicitJob = regexp.MustCompile(`(?:岗位|职位)(?:是|为|：|:)[ ]*([^，,。；;！？]+)`)
var monthDay = regexp.MustCompile(`([0-9]{1,2})月([0-9]{1,2})[日号]`)

// Build the proposed graph first. A missing language match must never switch
// off validation of a fact that would be written on approval.
func (c *conversation) validatePrivate() error {
	entities := map[string]*EntityDraft{}
	var carrier, employee *BatchItem
	var claims []*BatchItem
	self := false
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
		}
		if i.Kind == "claim" && (i.Predicate == "position" || i.Predicate == "works_at") {
			claims = append(claims, i)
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
			if self {
				return errClarify
			}
			self = true
		}
		if len(p.Affiliations) > 0 {
			// One assertion must identify one unambiguous person and workplace.
			if employee != nil || len(p.Affiliations) != 1 {
				return errClarify
			}
			employee = i
		}
		entities["@"+i.ID] = p
	}
	if carrier == nil {
		return errProposal
	}
	interview := strings.Contains(c.question, "面试") || strings.Contains(c.question, "应聘")
	if interview && carrier.OccurredAt != "" {
		if err := c.interviewDate(carrier.OccurredAt); err != nil {
			return err
		}
	}
	onboarding := strings.Contains(carrier.Title, "入职") || strings.Contains(carrier.Title, "上班") || strings.Contains(carrier.Title, "任职")
	if employee == nil {
		if len(claims) > 0 || onboarding {
			return errClarify
		}
		return nil
	}
	for _, p := range entities {
		if p.Kind == "organization" && companyUnit.MatchString(normalized(p.Name)) {
			return errClarify
		}
	}
	a := &employee.Profile.Affiliations[0]
	org := entities[a.OrganizationID]
	if org == nil || org.Kind != "organization" || a.ValidTo != "" {
		return errClarify
	}
	department := ""
	if a.DepartmentID != "" {
		team := entities[a.DepartmentID]
		if team == nil || team.Kind != "team" || team.OrganizationID != a.OrganizationID {
			return errClarify
		}
		department = team.Name
	}
	actor := "@" + employee.ID
	if len(carrier.Participants) > 0 && !slices.Contains(carrier.Participants, actor) {
		return errClarify
	}
	for _, claim := range claims {
		if claim.SubjectID != actor || claim.ValidTo != "" {
			return errClarify
		}
		if claim.Predicate == "position" && (a.Title == "" || claim.Value != a.Title) || claim.Predicate == "works_at" && claim.ObjectID != a.OrganizationID {
			return errClarify
		}
	}

	if employee.Title == "本人" {
		for _, ref := range carrier.Participants {
			if ref != actor && ref != a.OrganizationID && ref != a.DepartmentID {
				return errClarify
			}
		}
	}
	if employee.Title != "本人" {
		// An interviewer's stated role is evidence of that role only. The
		// interview date cannot establish when the interviewer started work.
		text := normalized(c.question)
		title := normalized(a.Title)
		person := normalized(employee.Title)
		company := normalized(org.Name)
		if onboarding || department != "" || title == "" || a.ValidFrom != "" || !interview ||
			!strings.Contains(text, company+"的"+title+person) && !strings.Contains(text, person+"是"+company+"的"+title) {
			return errClarify
		}
		for _, claim := range claims {
			if claim.ValidFrom != "" {
				return errClarify
			}
		}
		return nil
	}
	if interview {
		return errClarify
	}
	return c.validateSelfJob(employee, org.Name, department, carrier, claims)
}

// A subject followed only by timing information can govern the next
// comma-separated clause. Never carry it across another actor or sentence.
func employmentClauses(text string) []string {
	var clauses []string
	var prefix string
	for _, part := range strings.Split(strings.ReplaceAll(text, ",", "，"), "，") {
		part = prefix + strings.TrimRight(strings.TrimSpace(part), "。；;！!.")
		prefix = ""
		if rest, ok := strings.CutPrefix(part, "我"); ok && jobModifiers.MatchString(rest) {
			prefix = part
		} else if rest, ok := strings.CutPrefix(part, "本人"); ok && jobModifiers.MatchString(rest) {
			prefix = part
		} else {
			clauses = append(clauses, part)
		}
	}
	return clauses
}

func (c *conversation) validateSelfJob(employee *BatchItem, org, department string, carrier *BatchItem, claims []*BatchItem) error {
	a := &employee.Profile.Affiliations[0]
	var when string
	found, role := false, false
	for _, part := range employmentClauses(c.question) {
		if matches := selfJob.FindAllStringSubmatch(part, -1); len(matches) > 0 {
			if found || len(matches) != 1 {
				return errClarify
			}
			m := matches[0]
			if !jobModifiers.MatchString(m[1]) || !matchesWorkplace(m[2]+m[3], org, department) {
				return errClarify
			}
			when = m[1]
			found = true
			continue
		}
		if m := explicitJob.FindStringSubmatch(part); m != nil {
			if !found || m[0] != part || normalized(a.Title) != normalized(m[1]) {
				return errClarify
			}
			role = true
			continue
		}
		// Only a continuation of this employment statement can supply a date.
		// Do not borrow a date from a different person's plans in the same turn.
		if found {
			for _, verb := range []string{"上班", "入职", "任职"} {
				if prefix, ok := strings.CutSuffix(part, verb); ok {
					if !jobModifiers.MatchString(prefix) {
						return errClarify
					}
					when += prefix
					break
				}
			}
		}
	}
	if !found || !role && a.Title != "" {
		return errClarify
	}
	day, err := employmentDay(when, c.stamp)
	if err != nil {
		return err
	}
	if err = checkJobDate(&a.ValidFrom, day, true); err != nil {
		return err
	}
	if a.ValidFrom != "" {
		employee.Reason = "请核对本人任职起始日 " + a.ValidFrom[:10] + "。"
	}
	for _, claim := range claims {
		if err = checkJobDate(&claim.ValidFrom, day, true); err != nil {
			return err
		}
	}
	return checkJobDate(&carrier.OccurredAt, day, false)
}

// Derive explicit boundaries from the utterance, not from the model's
// organization name. A flattened company/team would otherwise match verbatim.
func matchesWorkplace(place, organization, department string) bool {
	place, organization, department = normalized(place), normalized(organization), normalized(department)
	if place == "" {
		return false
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

// Resolve the local day once, solely from the speaker's evidence.
// Zero means no date was asserted. It never authorizes a model-supplied date.
func employmentDay(text, stamp string) (time.Time, error) {
	today, err := time.Parse(time.RFC3339, stamp)
	if err != nil {
		return time.Time{}, errClarify
	}
	day := today
	switch {
	case strings.Contains(text, "明天"):
		if strings.Contains(text, "今天") {
			return time.Time{}, errClarify
		}
		day = today.AddDate(0, 0, 1)
	case strings.Contains(text, "今天"):
	case monthDay.MatchString(text):
		year := explicitYear.FindStringSubmatch(text)
		if year == nil {
			return time.Time{}, errClarify
		}
		md := monthDay.FindStringSubmatch(text)
		day, err = time.ParseInLocation("2006-1-2", year[1]+"-"+md[1]+"-"+md[2], today.Location())
		if err != nil || !matchesCalendar(text, day, true, true) {
			return time.Time{}, errClarify
		}
	default:
		if strings.ContainsAny(text, "年月日号") {
			return time.Time{}, errClarify
		}
		return time.Time{}, nil
	}
	if !matchesCalendar(text, day, false, false) {
		return time.Time{}, errClarify
	}
	return time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, today.Location()), nil
}

func checkJobDate(raw *string, day time.Time, start bool) error {
	if *raw != "" {
		supplied, err := time.Parse(time.RFC3339, *raw)
		if err != nil {
			return errProposal
		}
		if day.IsZero() || supplied.In(day.Location()).Format(time.DateOnly) != day.Format(time.DateOnly) {
			return errClarify
		}
	}
	// Preserve an event's actual time and leave optional event dates unset.
	if start && !day.IsZero() {
		*raw = day.Format(time.RFC3339)
	}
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
