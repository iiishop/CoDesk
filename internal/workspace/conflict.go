package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
)

type RecordSnapshot struct {
	ID     string           `json:"id"`
	Rev    int64            `json:"rev"`
	Type   string           `json:"type"`
	Title  string           `json:"title"`
	Body   string           `json:"body"`
	Values map[string]Value `json:"values"`
}
type RestorePreview struct {
	Current  string `json:"current"`
	Proposed string `json:"proposed"`
	Modified bool   `json:"modified"`
	Stale    bool   `json:"stale"`
}

func recordSnapshot(tx *sql.Tx, id string) (x RecordSnapshot, err error) {
	var raw string
	err = tx.QueryRow("SELECT id,rev,type_id,title,body_md,attrs FROM knowledge_record WHERE id=? AND state='active'", id).Scan(&x.ID, &x.Rev, &x.Type, &x.Title, &x.Body, &raw)
	if err == nil {
		err = json.Unmarshal([]byte(raw), &x.Values)
	}
	return
}

// Only an approved record can supply the previous values. Bind a unique
// natural match, or require an explicit target if the title is ambiguous.
func bindRecord(tx *sql.Tx, i *BatchItem) error {
	if i.Before != nil {
		return ErrConflict
	}
	if i.Target == "" {
		if i.Base != 0 {
			return ErrConflict
		}
		if strings.HasPrefix(i.Type, "@") {
			return nil
		}
		var count int
		if e := tx.QueryRow("SELECT count(*),coalesce(min(id),'') FROM knowledge_record WHERE state='active' AND type_id=? AND title=?", i.Type, i.Title).Scan(&count, &i.Target); e != nil {
			return e
		}
		if count == 0 {
			return nil
		}
		if count != 1 {
			return ErrConflict
		}
	} else if i.Base < 1 {
		return ErrConflict
	}
	x, e := recordSnapshot(tx, i.Target)
	if errors.Is(e, sql.ErrNoRows) {
		return ErrConflict
	}
	if e != nil {
		return e
	}
	if x.Type != i.Type || i.Base != 0 && x.Rev != i.Base {
		return ErrConflict
	}
	i.Before = &x
	i.Base = x.Rev
	return nil
}

func resolveChoices(items []BatchItem, skip map[string]bool, choices map[string]string) error {
	used := 0
	for _, i := range items {
		for _, dep := range i.Depends {
			if skip[dep] {
				skip[i.ID] = true
			}
		}
		if i.Before == nil && i.PriorClaim == nil || skip[i.ID] {
			continue
		}
		switch choices[i.ID] {
		case "keep_existing":
			skip[i.ID] = true
		case "keep_both", "use_new":
		default:
			return ErrConflict
		}
		used++
	}
	if used != len(choices) {
		return ErrConflict
	}
	return nil
}

func checkRecord(tx *sql.Tx, i BatchItem) error {
	if i.Before == nil {
		var duplicate bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM knowledge_record WHERE state='active' AND type_id=? AND title=?)", i.Type, i.Title).Scan(&duplicate); err != nil {
			return err
		}
		if duplicate || i.Target != "" || i.Base != 0 {
			return ErrConflict
		}
		return nil
	}
	current, e := recordSnapshot(tx, i.Target)
	if errors.Is(e, sql.ErrNoRows) {
		return ErrConflict
	}
	if e != nil {
		return e
	}
	if current.Rev != i.Base || current.Type != i.Type || !reflect.DeepEqual(current, *i.Before) {
		return ErrConflict
	}
	for _, v := range current.Values {
		if _, e := immutableCitation(tx, v); e != nil {
			return e
		}
	}
	return nil
}
func immutableCitation(tx *sql.Tx, v Value) (Citation, error) {
	return valueCitation(tx, v, true)
}

// Detail projections are outside the proposal digest. The underlying source
// IDs, hashes, target revision and before snapshot remain digest-bound.
func (s *Service) projectBatch(tx *sql.Tx, b *Batch) error {
	if _, ok := captureSource(*b); (ok || b.AssignmentSource != nil) && b.State == "applied" {
		var event string
		if e := tx.QueryRow("SELECT id FROM local_event WHERE subject_type='proposal_batch' AND subject_id=? AND outcome='applied'", b.ID).Scan(&event); e != nil {
			return e
		}
		refs, e := captureDependencies(tx, event)
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			b.BlockedBy = refs
		}
	}
	b.Citations = map[string]Citation{}
	b.Restores = map[string]RestorePreview{}
	b.Latest = map[string]RecordSnapshot{}
	for _, i := range b.Items {
		if i.Kind == "compensation" {
			var rev, head int64
			var current string
			e := tx.QueryRow(`SELECT c.to_rev,r.head_rev,CASE WHEN r.deleted THEN '{"deleted":true}'
 WHEN c.kind='entry' THEN (SELECT json_object('folder',folder,'alias',alias) FROM entry WHERE id=c.object)
 ELSE coalesce((SELECT snapshot FROM object_version WHERE kind=c.kind AND object=c.object AND rev=r.head_rev),'') END
 FROM change_set c JOIN object_ref r ON r.kind=c.kind AND r.id=c.object
 JOIN local_event l ON l.id=c.event_id JOIN proposal_batch p ON p.caused_by=l.subject_id
 WHERE p.id=? AND l.subject_type='proposal_batch' AND l.outcome='applied' AND c.item=? AND c.kind=? AND c.object=?`, b.ID, i.ID, i.Type, i.Title).Scan(&rev, &head, &current)
			if e != nil {
				return e
			}
			if coreItem(i.Type) && current != `{"deleted":true}` {
				current, e = s.currentCore(tx, i.Type, i.Title)
				if e != nil {
					return e
				}
			}
			if i.Type == "work_item" && current != `{"deleted":true}` {
				current, e = assignmentSnapshot(tx, i.Title)
				if e != nil {
					return e
				}
			}
			proposed := i.Body
			if proposed == "{}" {
				proposed = `{"deleted":true}`
			}
			b.Restores[i.ID] = RestorePreview{current, proposed, head != rev || i.Reason != "", head != i.Base}
			continue
		}
		if i.Kind != "knowledge_record" {
			continue
		}
		sides := []map[string]Value{i.Values}
		if i.Before != nil {
			sides = append(sides, i.Before.Values)
			latest, e := recordSnapshot(tx, i.Target)
			if e == nil {
				b.Latest[i.ID] = latest
				sides = append(sides, latest.Values)
			} else if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
		}
		for _, values := range sides {
			for _, v := range values {
				c, e := immutableCitation(tx, v)
				if e != nil {
					return e
				}
				b.Citations[c.ID] = c
			}
		}
	}
	return nil
}
