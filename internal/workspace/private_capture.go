package workspace

import (
	"slices"

	"strings"
	"time"
)

func (c *conversation) validatePrivate() error {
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
	if err := c.verifyBasis(carrier, employee, entities); err != nil {
		return err
	}
	for _, id := range carrier.Participants {
		if entities[id] == nil {
			return errClarify
		}
	}
	if carrier.OccurredAt != "" {
		if _, err := time.Parse(time.RFC3339, carrier.OccurredAt); err != nil {
			return errClarify
		}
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

	if a.DepartmentID != "" {
		team := entities[a.DepartmentID]
		if team == nil || team.Kind != "team" || team.OrganizationID != a.OrganizationID {
			return errClarify
		}
	}
	actor := "@" + employee.ID
	if len(carrier.Participants) > 0 && !slices.Contains(carrier.Participants, actor) {
		return errClarify
	}
	for _, claim := range claims {
		if claim.ValidFrom == "" {
			claim.ValidFrom = a.ValidFrom
		}
		if claim.ValidFrom != a.ValidFrom || claim.SubjectID != actor || claim.ValidTo != "" {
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
	if a.Title != "" && !strings.Contains(normalized(c.question), normalized(a.Title)) {
		return errClarify
	}
	if a.ValidFrom != "" {
		if _, err := time.Parse(time.RFC3339, a.ValidFrom); err != nil {
			return errClarify
		}
	}
	return nil
}

// The model supplies a separate factual basis for a personnel/event graph.
// Check referential consistency, literal spans and local calendar days only.
// No inference from the wording of the user's message is permitted here.
type captureBasis struct {
	Actor        string `json:"actor"`
	Organization string `json:"organization"`
	Team         string `json:"team"`
	Role         string `json:"role"`
	Day          string `json:"day"`
	Event        string `json:"event"`
}

func (c *conversation) verifyBasis(carrier, employee *BatchItem, entities map[string]*EntityDraft) error {
	b := c.basis
	if b == nil {
		if employee != nil || carrier.OccurredAt != "" || len(entities) > 0 {
			return errClarify
		}
		return nil
	}
	if b.Actor != "" && len(entities) > 0 && missingActor(entities, b.Actor) {
		return errClarify
	}
	if b.Event != carrier.Title || !validDay(b.Day) {
		return errClarify
	}
	for _, v := range []string{b.Organization, b.Team, b.Role, b.Actor} {
		if v != "本人" && !strings.Contains(normalized(c.question), normalized(v)) {
			return errClarify
		}
	}
	for id, entity := range entities {
		switch entity.Kind {
		case "person":
			if slices.Contains(carrier.Participants, id) && b.Actor != "" && entity.Name != b.Actor {
				return errClarify
			}
		case "organization":
			if entity.Name != b.Organization {
				return errClarify
			}
		case "team":
			if entity.Name != b.Team || entities[entity.OrganizationID].Name != b.Organization {
				return errClarify
			}
		}
	}
	matches := func(raw string) bool {
		stamp, e := time.Parse(time.RFC3339, c.stamp)
		if e != nil {
			return false
		}
		at, e := time.Parse(time.RFC3339, raw)
		return e == nil && at.In(stamp.Location()).Format(time.DateOnly) == b.Day
	}
	if carrier.OccurredAt != "" && !matches(carrier.OccurredAt) {
		return errClarify
	}
	if employee != nil {
		a := employee.Profile.Affiliations[0]
		if employee.Title != b.Actor || b.Role != a.Title || (a.DepartmentID == "") != (b.Team == "") || a.ValidFrom != "" && !matches(a.ValidFrom) {
			return errClarify
		}
	}
	return nil
}

func missingActor(entities map[string]*EntityDraft, actor string) bool {
	for _, p := range entities {
		if p.Kind == "person" && p.Name == actor {
			return false
		}
	}
	return true
}
