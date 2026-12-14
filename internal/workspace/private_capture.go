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
var multipleUnits = regexp.MustCompile(`(?:公司|集团|企业|银行|大学|医院|部|组|中心|团队|室)(?:和|与|及|以及)`)
var companyUnit = regexp.MustCompile(`^(.+?(?:公司|集团|企业|银行|大学|医院))(?:的(.+)|(.+(?:办公室|部|组|中心|团队|科|处|室)))$`)
var explicitYear = regexp.MustCompile(`([0-9]{4})年`)
var explicitJob = regexp.MustCompile(`(?:岗位|职位)(?:是|为|：|:)[ ]*([^，,。；;！？]+)`)
var monthDay = regexp.MustCompile(`([0-9]{1,2})月([0-9]{1,2})[日号]`)

// Build the proposed graph first. A missing language match must never switch
// off validation of a fact that would be written on approval.
func (c *conversation) validatePrivate() error {
	if intent := parseIntroduction(c.question); intent.statementOnly || intent.clarify || asksQuotation(c.question) {
		return errClarify
	}
	entities := map[string]*EntityDraft{}
	var carrier, employee *BatchItem
	var claims []*BatchItem
	var self string
	for j := range c.items {
		i := &c.items[j]
		if i.Assignment != nil || !coreItem(i.Kind) || i.Target != "" || internalText.MatchString(i.Title) {
			return errProposal
		}
		if internalText.MatchString(i.Reason) {
			i.Reason = ""
		}
		if i.Source != nil {
			if carrier != nil {
				return errProposal
			}
			carrier = i
		} else if i.OccurredAt != "" {
			return errProposal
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
			if self != "" {
				return errClarify
			}
			self = "@" + i.ID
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
	// The carrier is independently writable. Resolve the source once, then
	// check its links and its timestamp independently of other proposed facts.
	evidence := strings.Join(c.capture.assertions, "，")
	interview := isInterview(evidence)
	// A label may contradict the source, but cannot establish a date.
	onboarding := strings.Contains(carrier.Title, "入职") || strings.Contains(carrier.Title, "上班") || strings.Contains(carrier.Title, "任职")
	if interview && onboarding || !interview && isInterview(carrier.Title) {
		return errClarify
	}
	job, err := readJobEvidence(evidence, c.stamp)
	if err != nil {
		return err
	}
	if onboarding && !job.found && !strings.Contains(evidence, carrier.Title) {
		return errClarify
	}
	if err := c.eventWorkplace(job, interview).validateEntities(entities); err != nil {
		return err
	}
	if err := c.validateParticipants(carrier.Participants, job, interview, self, entities); err != nil {
		return err
	}
	if carrier.OccurredAt != "" {
		if err := c.validateEventDate(carrier, job, interview); err != nil {
			return err
		}
	}
	if name := selfName(c.question); name != "" {
		return c.bindName(name)
	}
	if employee == nil {
		if len(claims) > 0 {
			return errClarify
		}
		return nil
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
		if department != "" || title == "" || a.ValidFrom != "" || !interview ||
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
	return job.validate(employee, org.Name, department, claims)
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

type jobEvidence struct {
	found bool
	place workplace
	role  string
	day   time.Time
}

// Extract the speaker's timeline without depending on which items the
// model chose to stage. A different person's plans cannot supply this date.
func readJobEvidence(text, stamp string) (jobEvidence, error) {
	var job jobEvidence
	var when string
	for _, part := range employmentClauses(text) {
		if matches := selfJob.FindAllStringSubmatch(part, -1); len(matches) > 0 {
			if job.found || len(matches) != 1 || !jobModifiers.MatchString(matches[0][1]) {
				return job, errClarify
			}
			m := matches[0]
			job.found = true
			job.place = splitWorkplace(m[2] + m[3])
			when = m[1]
			continue
		}
		if m := explicitJob.FindStringSubmatch(part); m != nil {
			if !job.found || m[0] != part || job.role != "" && normalized(job.role) != normalized(m[1]) {
				return job, errClarify
			}
			job.role = m[1]
			continue
		}
		if !job.found {
			continue
		}
		for _, verb := range []string{"上班", "入职", "任职"} {
			if prefix, ok := strings.CutSuffix(part, verb); ok {
				if !jobModifiers.MatchString(prefix) {
					return job, errClarify
				}
				when += prefix
				break
			}
		}
	}
	if job.found {
		var err error
		job.day, err = assertedDay(when, stamp)
		if err != nil {
			return job, err
		}
	}
	return job, nil
}

func (job jobEvidence) validate(employee *BatchItem, org, department string, claims []*BatchItem) error {
	a := &employee.Profile.Affiliations[0]
	if !job.found || job.place.company != normalized(org) || job.place.team != normalized(department) || normalized(a.Title) != normalized(job.role) {
		return errClarify
	}
	if err := checkLocalDay(&a.ValidFrom, job.day, true); err != nil {
		return err
	}
	if a.ValidFrom != "" {
		employee.Reason = "请核对本人任职起始日 " + a.ValidFrom[:10] + "。"
	}
	for _, claim := range claims {
		if err := checkLocalDay(&claim.ValidFrom, job.day, true); err != nil {
			return err
		}
	}
	return nil
}

func isInterview(text string) bool {
	return strings.Contains(text, "面试") || strings.Contains(text, "应聘")
}

// A person named as background in a different clause is not necessarily
// involved in this event. Only link people supported by the event itself.
func (c *conversation) validateParticipants(ids []string, job jobEvidence, interview bool, self string, entities map[string]*EntityDraft) error {
	if len(ids) == 0 {
		return nil
	}
	if job.found && interview {
		return errClarify
	}
	var source string
	if !job.found {
		for _, part := range c.capture.assertions {
			if interview && !isInterview(part) {
				continue
			}
			if source != "" {
				return errClarify
			}
			source = part
		}
		if source == "" {
			return errClarify
		}
	}
	for _, id := range ids {
		p := entities[id]
		if p == nil {
			return errClarify
		}
		if job.found {
			// A first-person job assertion identifies one employee. All
			// organizations and teams were checked before traversing links.
			if p.Kind == "person" && id != self {
				return errClarify
			}
			continue
		}
		if id == self {
			if !firstPerson.MatchString(source) && selfName(c.question) == "" {
				return errClarify
			}
		} else if !strings.Contains(normalized(source), normalized(p.Name)) {
			return errClarify
		}
	}
	return nil
}

func (c *conversation) validateEventDate(event *BatchItem, job jobEvidence, interview bool) error {
	// A generated title cannot select the calendar or exempt the event.
	// Only an asserted, unambiguous local day authorizes an event timestamp.
	if interview {
		if job.found || len(c.capture.assertions) != 1 {
			return errClarify
		}
		return c.interviewDate(event.OccurredAt, c.capture.assertions[0])
	}
	if job.found {
		return checkLocalDay(&event.OccurredAt, job.day, false)
	}
	if len(c.capture.assertions) != 1 {
		return errClarify
	}
	day, err := assertedDay(c.capture.assertions[0], c.stamp)
	if err != nil {
		return err
	}
	return checkLocalDay(&event.OccurredAt, day, false)
}

// An entity is persisted even when no other item references it. Derive the
// expected names from the source, never by joining model-selected fragments.
type workplace struct{ company, team string }

func splitWorkplace(place string) workplace {
	place = normalized(place)
	if strings.ContainsAny(place, "、或/") || multipleUnits.MatchString(place) {
		return workplace{}
	}
	if parts := companyUnit.FindStringSubmatch(place); parts != nil {
		return workplace{parts[1], parts[2] + parts[3]}
	}
	org, team, split := strings.Cut(place, "的")
	if !split && eventTeam.MatchString(place) {
		// A unit without a clear parent cannot establish a company.
		return workplace{}
	}
	return workplace{org, team}
}

// Outside a first-person job assertion (e.g. an interview), require a
// single bounded organization in the event clause. A role after 的 is
// not a department. Unresolved unit boundaries require clarification.
var eventCompany = regexp.MustCompile(`(?:^|和|与|在|到|是|加入|属于|应聘)([^和与在到是的，。；、]+(?:公司|集团|企业|银行|大学|医院))`)
var afterCompany = regexp.MustCompile(`^(?:$|的|参加|进行|面试|应聘|举行|开会|见面|[。！？])`)
var eventTeam = regexp.MustCompile(`^的?([^的，。；、]+(?:办公室|部|组|中心|团队|科|处|室))(?:$|的|参加|进行|面试)`)

func (c *conversation) eventWorkplace(job jobEvidence, interview bool) workplace {
	if job.found {
		if interview {
			return workplace{}
		}
		return job.place
	}
	var place workplace
	for _, assertion := range c.capture.assertions {
		if interview && !isInterview(assertion) {
			continue
		}
		text := normalized(assertion)
		matches := eventCompany.FindAllStringSubmatchIndex(text, -1)
		if len(matches) != 1 || place.company != "" {
			return workplace{}
		}
		m := matches[0]
		place.company = text[m[2]:m[3]]
		rest := text[m[3]:]
		if unit := eventTeam.FindStringSubmatch(rest); unit != nil {
			place.team = unit[1]
		} else if !afterCompany.MatchString(rest) {
			return workplace{}
		}
	}
	return place
}

func (place workplace) validateEntities(entities map[string]*EntityDraft) error {
	for _, p := range entities {
		name := normalized(p.Name)
		switch p.Kind {
		case "organization":
			if place.company == "" || name != place.company {
				return errClarify
			}
		case "team":
			parent := entities[p.OrganizationID]
			if place.team == "" || name != place.team || normalized(parent.Name) != place.company {
				return errClarify
			}
		case "person":
			if name == place.company || name == place.team {
				return errClarify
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

// Resolve the local day once, solely from the speaker's evidence.
// Zero means no date was asserted. It never authorizes a model-supplied date.
func assertedDay(text, stamp string) (time.Time, error) {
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

func checkLocalDay(raw *string, day time.Time, start bool) error {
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
func (c *conversation) interviewDate(raw, text string) error {
	today, err := time.Parse(time.RFC3339, c.stamp)
	if err != nil {
		return errClarify
	}
	when, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return errProposal
	}
	when = when.In(today.Location())
	requireYear := when.Year() != today.Year() || when.Month() != today.Month() || when.Day() > today.Day() || strings.Contains(text, "去年")
	if !matchesCalendar(text, when, true, requireYear) {
		return errClarify
	}
	return nil
}
