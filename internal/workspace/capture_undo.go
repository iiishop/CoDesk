package workspace

import (
	"database/sql"
	"encoding/json"
)

// The dependency scan runs before any inverse. Exclude only owners whose
// writes this exact event is about to undo. Later edits are checked separately.
func captureDependencies(tx *sql.Tx, event string) ([]Ref, error) {
	rows, e := tx.Query(`WITH own AS (SELECT object FROM change_set WHERE event_id=?1),
 created AS (SELECT object FROM change_set WHERE event_id=?1 AND from_rev=0 AND kind IN ('entity','exchange','document','commitment','claim','work_item')),
 refs(kind,id) AS (
 SELECT 'entity',id FROM entity WHERE deleted=0 AND (redirect_to IN created OR organization_id IN created)
 UNION SELECT 'organization_relation',id FROM active_organization_relation WHERE source_id IN created OR target_id IN created
 UNION SELECT 'entity',a.entity_id FROM entity_affiliation a JOIN entity e ON e.id=a.entity_id
 WHERE (a.organization_id IN created OR a.department_id IN created) AND e.deleted=0 AND e.redirect_to IS NULL
 UNION SELECT 'exchange',p.exchange_id FROM exchange_participant p WHERE p.entity_id IN created
 UNION SELECT 'claim',id FROM claim WHERE subject_id IN created OR object_id IN created OR project_id IN created OR supersedes_id IN created
 UNION SELECT 'commitment',id FROM commitment WHERE promisor_id IN created OR promisee_id IN created OR exchange_id IN created
 UNION SELECT 'work_item',id FROM work_item WHERE owner_id IN created
 UNION SELECT 'work_item',item FROM blocked_by WHERE blocker IN created
 UNION SELECT 'work_item',work FROM assignment_live l,json_each(l.data,'$.roles') r WHERE r.value->>'$.entity.id' IN created
 UNION SELECT 'work_item',work FROM assignment_live l,json_each(l.data,'$.waits') r WHERE r.value->>'$.person.entity.id' IN created
 UNION SELECT 'claim',ce.claim_id FROM evidence ev JOIN claim_evidence ce ON ce.evidence_id=ev.id WHERE ev.source_id IN created
 UNION SELECT 'commitment',cm.id FROM evidence ev JOIN commitment cm ON ev.id IN(cm.evidence_id,cm.completion_evidence_id) WHERE ev.source_id IN created
 UNION SELECT 'entry',id FROM entry WHERE doc IN created
 UNION SELECT 'knowledge_record',f.record_id FROM field_reference f JOIN knowledge_record r ON r.id=f.record_id AND r.rev=f.rev WHERE f.target_id IN created
 UNION SELECT CASE WHEN source_id IN created THEN target_kind ELSE source_kind END,
 CASE WHEN source_id IN created THEN target_id ELSE source_id END FROM object_link WHERE id NOT IN own AND (source_id IN created OR target_id IN created)
 )
 SELECT refs.kind,refs.id,coalesce(o.head_rev,rel.revision) FROM refs
 LEFT JOIN object_ref o ON o.kind=refs.kind AND o.id=refs.id
 LEFT JOIN active_organization_relation rel ON refs.kind='organization_relation' AND rel.id=refs.id
 WHERE refs.id NOT IN own AND (o.deleted=0 OR rel.id IS NOT NULL) ORDER BY refs.kind,refs.id`, event)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(r *sql.Rows) (v Ref, e error) { e = r.Scan(&v.Kind, &v.ID, &v.Revision); return })
}

func matchesCaptureHead(head Ref, current string) bool {
	switch head.Kind {
	case "entity", "exchange", "document", "commitment":
		// A merged profile can resolve to another ID. Never undo that redirect.
		var snapshot struct {
			Ref Ref `json:"ref"`
		}
		return json.Unmarshal([]byte(current), &snapshot) == nil && snapshot.Ref == head
	}
	return false
}

// The inverse belongs to the original change. The write targets the checked head.
func (s *Service) restoreCore(tx *sql.Tx, r Ref, appliedRev int64, inverse string) error {
	if (inverse == "{}") != (appliedRev == 1) {
		return ErrConflict
	}
	if inverse != "{}" {
		switch r.Kind {
		case "entity":
			var old EntityDraft
			if err := json.Unmarshal([]byte(inverse), &old); err != nil {
				return err
			}
			if old.Ref.Kind != r.Kind || old.Ref.ID != r.ID || old.Ref.Revision+1 != appliedRev {
				return ErrConflict
			}
			old.Ref = r
			// Null means preserve in saveEntity. Here an empty prior list must clear
			// values that were appended by the batch.
			if old.Aliases == nil {
				old.Aliases = []Alias{}
			}
			if old.Affiliations == nil {
				old.Affiliations = []Affiliation{}
			}
			if old.Contacts == nil {
				old.Contacts = []Contact{}
			}
			if old.Attributes == nil {
				old.Attributes = []Attribute{}
			}
			if old.Tags == nil {
				old.Tags = []string{}
			}
			_, err := s.saveEntity(tx, old)
			return err
		case "claim":
			_, err := tx.Exec("UPDATE claim SET revision=revision+1,changed_at='',changed_status='',closed_valid_to='' WHERE id=?", r.ID)
			return err
		default:
			return ErrConflict
		}
	}
	name, err := table(r.Kind)
	if err != nil {
		return err
	}
	extra := ""
	if r.Kind == "claim" {
		extra = ",supersedes_id=NULL"
	}
	if _, err = tx.Exec("UPDATE "+name+" SET deleted=1,revision=revision+1"+extra+" WHERE id=?", r.ID); err != nil {
		return err
	}
	return s.refreshIndex(tx, r)
}

func (s *Service) currentCore(tx *sql.Tx, kind, id string) (string, error) {
	var v any
	var e error
	switch kind {
	case "entity":
		var ent Entity
		ent, e = s.entity(tx, id)
		if e == nil {
			e = s.loadProfile(tx, &ent)
		}
		v = ent
	case "document":
		v, e = s.document(tx, id, 0)
	case "exchange":
		v, e = s.exchange(tx, id)
	case "commitment":
		v, e = scanCommitment(tx.QueryRow(commitmentRows+" AND cm.id=?", id))
	case "claim":
		var raw string
		e = tx.QueryRow("SELECT json_object('predicate',predicate,'value',value,'objectId',object_id,'validFrom',valid_from,'validTo',valid_to,'changedStatus',changed_status,'closedValidTo',closed_valid_to) FROM claim WHERE id=?", id).Scan(&raw)
		return raw, e
	}
	if e != nil {
		return "", e
	}
	data, e := json.Marshal(v)
	return string(data), e
}
