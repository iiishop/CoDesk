package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
)

// Forward names the target as seen from the source. Reverse names the source
// as seen from the target. Both endpoints address the same revision stream.
type OrganizationRelationDraft struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	Source   Ref    `json:"source"`
	Target   Ref    `json:"target"`
	Forward  string `json:"forward"`
	Reverse  string `json:"reverse"`
}

type OrganizationRelation struct {
	OrganizationRelationDraft
	SourceName string `json:"sourceName"`
	TargetName string `json:"targetName"`
	Action     string `json:"action"`
	ChangedAt  string `json:"changedAt"`
}

const relationColumns = `id,revision,source_id,source_revision,source_name,target_id,target_revision,target_name,forward,reverse,action,changed_at`

func scanRelation(row scanner) (r OrganizationRelation, err error) {
	r.Source.Kind, r.Target.Kind = "entity", "entity"
	err = row.Scan(&r.ID, &r.Revision, &r.Source.ID, &r.Source.Revision, &r.SourceName, &r.Target.ID, &r.Target.Revision, &r.TargetName, &r.Forward, &r.Reverse, &r.Action, &r.ChangedAt)
	return
}

func relationHead(tx *sql.Tx, id string, revision int64) (OrganizationRelation, error) {
	r, err := scanRelation(tx.QueryRow("SELECT "+relationColumns+" FROM active_organization_relation WHERE id=? AND revision=?", id, revision))
	if errors.Is(err, sql.ErrNoRows) {
		return OrganizationRelation{}, ErrConflict
	}
	return r, err
}

func appendRelation(tx *sql.Tx, r OrganizationRelation, action string) (OrganizationRelation, error) {
	r.Revision++
	r.Action, r.ChangedAt = action, now()
	_, err := tx.Exec("INSERT INTO organization_relation_revision("+relationColumns+") VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", r.ID, r.Revision, r.Source.ID, r.Source.Revision, r.SourceName, r.Target.ID, r.Target.Revision, r.TargetName, r.Forward, r.Reverse, r.Action, r.ChangedAt)
	return r, err
}

func duplicateRelation(tx *sql.Tx, d OrganizationRelationDraft) (bool, error) {
	var found bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM active_organization_relation WHERE id<>?1 AND
 ((source_id=?2 AND target_id=?3 AND forward=?4 COLLATE NOCASE AND reverse=?5 COLLATE NOCASE) OR
 (source_id=?3 AND target_id=?2 AND forward=?5 COLLATE NOCASE AND reverse=?4 COLLATE NOCASE)))`, d.ID, d.Source.ID, d.Target.ID, d.Forward, d.Reverse).Scan(&found)
	return found, err
}

func (s *Service) organization(tx *sql.Tx, id string) (Entity, error) {
	e, err := s.entity(tx, id)
	if err != nil {
		return Entity{}, err
	}
	if e.Kind != "organization" {
		return Entity{}, errors.New("organization required")
	}
	return e, nil
}

func (s *Service) SaveOrganizationRelation(d OrganizationRelationDraft) (out OrganizationRelation, err error) {
	d.Forward, d.Reverse = strings.TrimSpace(d.Forward), strings.TrimSpace(d.Reverse)
	if d.Source.ID == d.Target.ID || !required(d.Forward, 512) || !required(d.Reverse, 512) || strings.ContainsRune(d.Forward+d.Reverse, 0) {
		return out, errors.New("invalid organization relation")
	}
	err = s.transaction(func(tx *sql.Tx) error {
		src, e := s.organization(tx, d.Source.ID)
		if e != nil {
			return e
		}
		dst, e := s.organization(tx, d.Target.ID)
		if e != nil {
			return e
		}
		if d.Source != src.Ref || d.Target != dst.Ref {
			return ErrConflict
		}
		action := "created"
		if d.ID == "" && d.Revision == 0 {
			d.ID = rand.Text()
		} else {
			old, e := relationHead(tx, d.ID, d.Revision)
			if e != nil {
				return e
			}
			if !(old.Source == d.Source && old.Target == d.Target || old.Target == d.Source && old.Source == d.Target) {
				return ErrConflict
			}
			action = "edited"
		}
		duplicate, e := duplicateRelation(tx, d)
		if e != nil {
			return e
		}
		if duplicate {
			return errors.New("duplicate organization relation")
		}
		out, e = appendRelation(tx, OrganizationRelation{OrganizationRelationDraft: d, SourceName: src.Name, TargetName: dst.Name}, action)
		return e
	})
	return
}

func (s *Service) EndOrganizationRelation(id string, revision int64) (out OrganizationRelation, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		current, e := relationHead(tx, id, revision)
		if e != nil {
			return e
		}
		out, e = appendRelation(tx, current, "ended")
		return e
	})
	return
}

func activeRelations(tx *sql.Tx, id string) ([]OrganizationRelation, error) {
	rows, err := tx.Query("SELECT "+relationColumns+" FROM active_organization_relation WHERE source_id=? OR target_id=? ORDER BY seq DESC", id, id)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (OrganizationRelation, error) { return scanRelation(row) })
}

func (s *Service) ListOrganizationRelations(id string) (out []OrganizationRelation, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		org, e := s.organization(tx, id)
		if e != nil {
			return e
		}
		out, e = activeRelations(tx, org.Ref.ID)
		return e
	})
	return
}

func (s *Service) OrganizationRelationHistory(id string) (out []OrganizationRelation, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		org, e := s.organization(tx, id)
		if e != nil {
			return e
		}
		rows, e := tx.Query(canonicalCTE+`, members AS (SELECT original FROM canonical WHERE canonical=?)
 SELECT `+relationColumns+` FROM organization_relation_revision
 WHERE source_id IN members OR target_id IN members ORDER BY rowid DESC`, org.Ref.ID)
		if e != nil {
			return e
		}
		out, e = collect(rows, func(row *sql.Rows) (OrganizationRelation, error) { return scanRelation(row) })
		return e
	})
	return
}

// Prefer any existing destination edge. Terminal events retain the original
// pair so even a collapsed self-edge remains inspectable after the merge.
func mergeOrganizationRelations(tx *sql.Tx, from string, dst Entity) error {
	relations, err := activeRelations(tx, from)
	if err != nil {
		return err
	}
	for _, old := range relations {
		next := old
		if old.Source.ID == from {
			next.Source, next.SourceName = dst.Ref, dst.Name
		} else {
			next.Target, next.TargetName = dst.Ref, dst.Name
		}
		action := "redirected"
		if next.Source.ID == next.Target.ID {
			next, action = old, "merged_self"
		} else if duplicate, err := duplicateRelation(tx, next.OrganizationRelationDraft); err != nil {
			return err
		} else if duplicate {
			next, action = old, "merged_duplicate"
		}
		if _, err = appendRelation(tx, next, action); err != nil {
			return err
		}
	}
	return nil
}
