package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"
)

type LinkDraft struct {
	Source Ref    `json:"source"`
	Target Ref    `json:"target"`
	Role   string `json:"role"`
}

type ObjectLink struct {
	ID string `json:"id"`
	LinkDraft
}

func (s *Service) LinkObjects(link LinkDraft) (out ObjectLink, err error) {
	if link.Source.Kind == "work_item" || link.Target.Kind == "work_item" {
		for _, r := range []Ref{link.Source, link.Target} {
			if r.Kind == "claim" || link.Source.Kind == link.Target.Kind {
				return out, errors.New("invalid work item link")
			}
		}
	}
	if link.Source.Kind == link.Target.Kind && link.Source.ID == link.Target.ID {
		return out, errors.New("reference must point to a different object")
	}
	switch link.Role {
	case "related", "mentions", "evidence":
	default:
		return out, errors.New("unsupported reference role")
	}
	err = s.transaction(func(tx *sql.Tx) error {
		if err := s.check(tx, link.Source); err != nil {
			return err
		}
		if err := s.check(tx, link.Target); err != nil {
			return err
		}
		out.LinkDraft = link
		return tx.QueryRowContext(s.ctx, `INSERT INTO object_link(id,source_kind,source_id,source_revision,target_kind,target_id,target_revision,role) VALUES (?,?,?,?,?,?,?,?)
			ON CONFLICT(source_kind,source_id,target_kind,target_id,role) DO UPDATE SET source_revision=excluded.source_revision,
			target_revision=excluded.target_revision,rev=object_link.rev+1 RETURNING id`, rand.Text(), link.Source.Kind, link.Source.ID, link.Source.Revision,
			link.Target.Kind, link.Target.ID, link.Target.Revision, link.Role).Scan(&out.ID)
	})
	return
}

func (s *Service) links(tx *sql.Tx, kind, id string) ([]ObjectLink, error) {
	rows, err := tx.QueryContext(s.ctx, canonicalCTE+`, matches AS (
	  SELECT ? AS id UNION SELECT original FROM canonical WHERE ?='entity' AND canonical=
	    (SELECT canonical FROM canonical WHERE original=?)
	) SELECT id,source_kind,source_id,source_revision,target_kind,target_id,target_revision,role
	FROM object_link WHERE (source_kind=? AND source_id IN matches) OR (target_kind=? AND target_id IN matches)
	ORDER BY role,id`, id, kind, id, kind, kind)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (link ObjectLink, err error) {
		err = row.Scan(&link.ID, &link.Source.Kind, &link.Source.ID, &link.Source.Revision, &link.Target.Kind, &link.Target.ID, &link.Target.Revision, &link.Role)
		return
	})
}

func (s *Service) ListLinks(kind, id string) (out []ObjectLink, err error) {
	if _, err = table(kind); err != nil && kind != "knowledge_record" && kind != "knowledge_type" {
		return
	}
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.links(tx, kind, id); return err })
	return
}
