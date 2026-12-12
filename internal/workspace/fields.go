package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
)

func validOptions(f Field) bool {
	if f.Kind != "enum" {
		return len(f.Options) == 0
	}
	if len(f.Options) < 1 || len(f.Options) > 128 {
		return false
	}
	seen := map[string]bool{}
	for _, s := range f.Options {
		if !required(s, 256) || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}
func checkReference(tx *sql.Tx, r Ref) error {
	switch r.Kind {
	case "entity", "claim", "exchange", "commitment", "document", "work_item", "knowledge_record", "knowledge_type", "local_event":
	default:
		return ErrConflict
	}
	var rev int64
	e := tx.QueryRow("SELECT head_rev FROM object_ref WHERE kind=? AND id=? AND deleted=0", r.Kind, r.ID).Scan(&rev)
	if errors.Is(e, sql.ErrNoRows) || e == nil && rev != r.Revision {
		return ErrConflict
	}
	return e
}
func fieldText(tx *sql.Tx, f Field, v Value) (string, error) {
	if f.Kind == "object" {
		if v.Ref == nil || v.Text != "" {
			return "", ErrConflict
		}
		if e := checkReference(tx, *v.Ref); e != nil {
			return "", e
		}
		b, e := json.Marshal(v.Ref)
		return string(b), e
	}
	if v.Ref != nil {
		return "", ErrConflict
	}
	if f.Kind == "enum" {
		if !slices.Contains(f.Options, v.Text) {
			return "", ErrConflict
		}
	} else if !validValue(f.Kind, v.Text) {
		return "", ErrConflict
	}
	return v.Text, nil
}
func resolveRef(r Ref, ids map[string]string) Ref {
	if strings.HasPrefix(r.ID, "@") {
		r.ID = ids[r.ID[1:]]
	}
	return r
}
func addLink(tx *sql.Tx, id string, link LinkDraft) error {
	if link.Source == link.Target || link.Source.Kind != "knowledge_record" && link.Target.Kind != "knowledge_record" {
		return ErrConflict
	}
	switch link.Role {
	case "related", "mentions":
	case "evidence":
		if link.Source.Kind != "knowledge_record" || link.Target.Kind != "document" && link.Target.Kind != "exchange" {
			return ErrConflict
		}
	default:
		return ErrConflict
	}
	for _, r := range []Ref{link.Source, link.Target} {
		if e := checkReference(tx, r); e != nil {
			return e
		}
	}
	res, e := tx.Exec(`INSERT INTO object_link(id,source_kind,source_id,source_revision,target_kind,target_id,target_revision,role) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, id, link.Source.Kind, link.Source.ID, link.Source.Revision, link.Target.Kind, link.Target.ID, link.Target.Revision, link.Role)
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e == nil && n != 1 {
		return ErrConflict
	}
	return e
}
