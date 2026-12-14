package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
)

func messageCitation(tx *sql.Tx, id string) (c Citation, err error) {
	c.ID = id
	c.Rev = 1
	err = tx.QueryRow("SELECT session_id,body,recorded_at FROM conversation_message WHERE id=?", id).Scan(&c.Doc, &c.Body, &c.Section)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrConflict
	}
	c.End = len(c.Body)
	c.QuoteHash = sum([]byte(c.Body))
	return
}
func valueCitation(tx *sql.Tx, v Value, historical bool) (Citation, error) {
	var c Citation
	var e error
	if strings.HasPrefix(v.Chunk, "chat:") {
		c, e = messageCitation(tx, v.Chunk)
	} else {
		source := "current_chunk"
		if historical {
			source = "chunk"
		}
		c, e = readCitation(tx.QueryRow("SELECT "+columns+" FROM "+source+" c WHERE c.id=?", v.Chunk))
	}
	if errors.Is(e, sql.ErrNoRows) || e == nil && c.QuoteHash != v.Hash {
		return Citation{}, ErrConflict
	}
	return c, e
}

func captureSource(b Batch) (BatchItem, bool) {
	for _, i := range b.Items {
		if i.Source != nil {
			return i, true
		}
	}
	return BatchItem{}, false
}

func appliedRefs(tx *sql.Tx, b Batch) (out map[string]Ref, err error) {
	rows, e := tx.Query(`SELECT item,kind,object,rev FROM object_version WHERE batch=? AND actor='desktop'`, b.ID)
	if e != nil {
		return nil, e
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	refs := map[string]Ref{}
	// Pure identity reuse has no inverse or new object version.
	for _, i := range b.Items {
		if i.Kind == "entity" && i.Target != "" && !slices.Contains(b.Skipped, i.ID) {
			refs[i.ID] = Ref{"entity", i.Target, i.Base}
		}
	}
	for rows.Next() {
		var key string
		var r Ref
		if e = rows.Scan(&key, &r.Kind, &r.ID, &r.Revision); e != nil {
			return nil, e
		}
		if !strings.HasPrefix(key, "@") {
			refs[key] = r
		}
	}
	return refs, rows.Err()
}

func (s *Service) captureEntity(tx *sql.Tx, i BatchItem, ids map[string]string) (Ref, string, error) {
	p := *i.Profile
	p.OrganizationID = resolveID(p.OrganizationID, ids)
	p.Affiliations = slices.Clone(p.Affiliations)
	for j := range p.Affiliations {
		a := &p.Affiliations[j]
		a.OrganizationID = resolveID(a.OrganizationID, ids)
		a.DepartmentID = resolveID(a.DepartmentID, ids)
	}
	match, e := matchEntity(tx, i, p.OrganizationID)
	if e != nil {
		return Ref{}, "", e
	}
	if match.ID != i.Target || match.Revision != i.Base {
		return Ref{}, "", ErrConflict
	}
	before := "{}"
	if i.Target != "" {
		if p.Bio == "" && len(p.Tags)+len(p.Aliases)+len(p.Affiliations)+len(p.Contacts)+len(p.Attributes) == 0 {
			return match, "", nil
		}
		old, e := s.entity(tx, i.Target)
		if e != nil {
			return Ref{}, "", e
		}
		if e = s.loadProfile(tx, &old); e != nil {
			return Ref{}, "", e
		}
		data, e := json.Marshal(old.EntityDraft)
		if e != nil {
			return Ref{}, "", e
		}
		before = string(data)
		p.Ref = old.Ref
		p.Name = old.Name
		if p.Bio == "" || p.Bio == old.Bio {
			p.Bio = old.Bio
		} else if old.Bio != "" {
			p.Bio = old.Bio + "\n" + p.Bio
		}
		p.Tags = append(old.Tags, p.Tags...)
		if len(p.Aliases) == 1 && p.Aliases[0].Scope == selfAlias {
			old.Aliases = slices.DeleteFunc(old.Aliases, func(a Alias) bool { return a.Scope == selfAlias && a.Source == "chat" })
		}
		p.Aliases = append(old.Aliases, p.Aliases...)
		p.Contacts = append(old.Contacts, p.Contacts...)
		p.Attributes = append(old.Attributes, p.Attributes...)
		p.Affiliations = append(old.Affiliations, p.Affiliations...)
	}
	saved, e := s.saveEntity(tx, p)
	return saved.Ref, before, e
}

func (s *Service) applyCore(tx *sql.Tx, b Batch, event string, i BatchItem, ids map[string]string, choice string) (Ref, string, error) {
	original, ok := captureSource(b)
	if !ok || original.Source.Doc != b.ID {
		return Ref{}, "", ErrConflict
	}
	src, e := messageCitation(tx, original.Source.ID)
	if e != nil {
		return Ref{}, "", e
	}
	if src != *original.Source {
		return Ref{}, "", ErrConflict
	}
	id := func(v string) string { return resolveID(v, ids) }
	switch i.Kind {
	case "entity":
		return s.captureEntity(tx, i, ids)
	case "document":
		d, e := s.saveDocument(tx, DocumentDraft{Title: i.Title, Markdown: i.Body})
		return d.Ref, "{}", e
	case "exchange":
		d := ExchangeDraft{Title: i.Title, Body: i.Body, Context: i.Context, OccurredAt: i.OccurredAt}
		for _, r := range i.Participants {
			person, e := s.entity(tx, id(r))
			if e != nil {
				return Ref{}, "", e
			}
			if person.Kind == "person" {
				d.Participants = append(d.Participants, person.Ref.ID)
			}
		}
		var out ExchangeDraft
		e = s.writeExchange(tx, d, &out, true)
		return out.Ref, "{}", e
	}
	carrier := Ref{original.Kind, ids[original.ID], 1}
	if carrier.ID == "" {
		return Ref{}, "", ErrConflict
	}
	anchor := EvidenceAnchor{Source: Ref{"conversation_message", src.ID, 1}, Quote: src.Body, EndByte: src.End}
	if i.Kind == "commitment" {
		d := CommitmentDraft{PromisorID: id(i.PromisorID), PromiseeID: id(i.PromiseeID), Body: i.Body, DueAt: i.DueAt, Status: "agreed", Evidence: &anchor}
		if carrier.Kind == "exchange" {
			d.ExchangeID = carrier.ID
		}
		cm, e := s.saveCommitment(tx, d)
		return cm.Ref, "{}", e
	}
	d := ClaimDraft{SubjectID: id(i.SubjectID), ObjectID: id(i.ObjectID), Predicate: i.Predicate, Value: i.Value, Layer: i.Layer, ValidFrom: i.ValidFrom, ValidTo: i.ValidTo, Status: "confirmed", Evidence: []EvidenceAnchor{anchor, {Source: carrier, Quote: original.Body, EndByte: len(original.Body)}}}
	prior, e := priorClaim(tx, i, d.SubjectID)
	if e != nil {
		return Ref{}, "", e
	}
	if !reflect.DeepEqual(prior, i.PriorClaim) {
		return Ref{}, "", ErrConflict
	}
	if choice == "use_new" {
		if prior == nil {
			return Ref{}, "", ErrConflict
		}
		d.Supersedes = prior.Ref
		d.ReplaceMode = "correction"
		if d.ValidFrom != "" && d.ValidFrom > prior.ValidFrom {
			d.ReplaceMode = "transition"
		}
	}
	if choice == "keep_both" {
		d.Layer = "inference"
	}
	if choice == "keep_both" && i.Predicate == "reports_to" {
		d.Status = "pending"
	}
	cl, e := s.saveClaim(tx, d)
	if e != nil {
		return Ref{}, "", e
	}
	if d.Supersedes.ID != "" {
		next := prior.Ref
		next.Revision++
		old, e := json.Marshal(prior)
		if e != nil {
			return Ref{}, "", e
		}
		e = recordDelta(tx, b.ID, event, "@prior:"+i.ID, next, string(old), d)
	}
	return cl.Ref, "{}", e
}

func recordDelta(tx *sql.Tx, batch, event, item string, r Ref, before string, value any) error {
	raw, e := json.Marshal(value)
	if e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO object_version VALUES(?,?,?,?,?,'desktop',unixepoch(),?,?)", r.Kind, r.ID, r.Revision, batch, item, string(raw), sum(raw)); e != nil {
		return e
	}
	_, e = tx.Exec("INSERT INTO change_set VALUES(?,?,?,?,?,?,?,NULL)", event, item, r.Kind, r.ID, r.Revision-1, r.Revision, before)
	return e
}

// The original and all accepted objects share the same immutable message.
// Links are journaled last so the reverse pass removes them first.
func (s *Service) linkCapture(tx *sql.Tx, b Batch, event string, ids map[string]string) error {
	original, ok := captureSource(b)
	if !ok {
		return nil
	}
	refs, e := appliedRefs(tx, b)
	if e != nil {
		return e
	}
	from := refs[original.ID]
	if from.ID == "" {
		return ErrConflict
	}
	targets := map[string]Ref{}
	for k, r := range refs {
		if ids[k] != "" && k != original.ID && r.Kind != "entry" {
			targets[r.ID] = r
		}
	}
	for _, id := range original.Participants {
		resolved := resolveID(id, ids)
		if strings.HasPrefix(resolved, "@") {
			continue
		}
		if _, ok := targets[resolved]; ok {
			continue
		}
		ent, e := s.entity(tx, resolved)
		if e != nil {
			return e
		}
		targets[ent.Ref.ID] = ent.Ref
	}
	for _, to := range targets {
		r := Ref{"object_link", rand.Text(), 1}
		link := LinkDraft{Source: from, Target: to, Role: "mentions"}
		if _, e = tx.Exec("INSERT INTO object_link VALUES(?,?,?,?,?,?,?,'mentions',1)", r.ID, from.Kind, from.ID, from.Revision, to.Kind, to.ID, to.Revision); e != nil {
			return e
		}
		if e = recordDelta(tx, b.ID, event, "@link:"+r.ID, r, "{}", link); e != nil {
			return e
		}
	}
	return nil
}

func selectedCapture(i BatchItem, items []BatchItem, skip map[string]bool) BatchItem {
	if i.Source != nil {
		i.Participants = slices.DeleteFunc(slices.Clone(i.Participants), func(id string) bool { return strings.HasPrefix(id, "@") && skip[id[1:]] })
	}
	if i.Profile != nil {
		p := *i.Profile
		p.Affiliations = slices.DeleteFunc(slices.Clone(p.Affiliations), func(a Affiliation) bool {
			for _, claim := range items {
				if claim.Kind != "claim" || !skip[claim.ID] || claim.SubjectID != "@"+i.ID {
					continue
				}
				if claim.Predicate == "position" && claim.Value == a.Title || claim.Predicate == "works_at" && claim.ObjectID == a.OrganizationID {
					return true
				}
			}
			return false
		})
		i.Profile = &p
	}
	return i
}
