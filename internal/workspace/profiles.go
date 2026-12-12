package workspace

import (
	"database/sql"
	"errors"
	"strings"
)

type Affiliation struct {
	OrganizationID   string `json:"organizationId"`
	OrganizationName string `json:"organizationName"`
	DepartmentID     string `json:"departmentId"`
	DepartmentName   string `json:"departmentName"`
	Title            string `json:"title"`
	IsCurrent        bool   `json:"isCurrent"`
	ValidFrom        string `json:"validFrom"`
	ValidTo          string `json:"validTo"`
	Note             string `json:"note"`
}
type Contact struct {
	Kind      string `json:"kind"`
	Value     string `json:"value"`
	Label     string `json:"label"`
	IsPrimary bool   `json:"isPrimary"`
}
type Attribute struct {
	Key   string `json:"key"`
	Value string `json:"value"`
	Note  string `json:"note"`
}

func profileRows[T any](tx *sql.Tx, id, query string, scan func(*sql.Rows, *T) error) ([]T, error) {
	rows, err := tx.Query(query, id)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (v T, err error) { err = scan(row, &v); return })
}

// Keep profile data out of the lightweight entity reads used by model prompts.
func (s *Service) loadProfile(tx *sql.Tx, e *Entity) error {
	id := e.Ref.ID
	var err error
	if err = tx.QueryRow(`SELECT e.bio,coalesce(o.id,''),coalesce(o.name,'') FROM entity e LEFT JOIN entity o ON o.id=e.organization_id WHERE e.id=?`, id).Scan(&e.Bio, &e.OrganizationID, &e.OrganizationName); err != nil {
		return err
	}
	e.Aliases, err = s.aliases(tx, id)
	if err != nil {
		return err
	}
	e.Tags, err = profileRows(tx, id, "SELECT tag FROM entity_tag WHERE entity_id=? ORDER BY rowid", func(r *sql.Rows, v *string) error { return r.Scan(v) })
	if err != nil {
		return err
	}
	e.Contacts, err = profileRows(tx, id, "SELECT kind,value,label,is_primary FROM entity_contact WHERE entity_id=? ORDER BY rowid", func(r *sql.Rows, c *Contact) error { return r.Scan(&c.Kind, &c.Value, &c.Label, &c.IsPrimary) })
	if err != nil {
		return err
	}
	e.Attributes, err = profileRows(tx, id, "SELECT key,value,note FROM entity_attribute WHERE entity_id=? ORDER BY rowid", func(r *sql.Rows, a *Attribute) error { return r.Scan(&a.Key, &a.Value, &a.Note) })
	if err != nil {
		return err
	}
	e.Affiliations, err = profileRows(tx, id, `SELECT o.id,o.name,coalesce(d.id,''),coalesce(d.name,''),a.title,a.is_current,a.valid_from,a.valid_to,a.note
 FROM entity_affiliation a JOIN entity o ON o.id=a.organization_id LEFT JOIN entity d ON d.id=a.department_id WHERE a.entity_id=? ORDER BY a.rowid`, func(r *sql.Rows, a *Affiliation) error {
		return r.Scan(&a.OrganizationID, &a.OrganizationName, &a.DepartmentID, &a.DepartmentName, &a.Title, &a.IsCurrent, &a.ValidFrom, &a.ValidTo, &a.Note)
	})
	return err
}

// Name-only lookup is scoped to a single parent. Ambiguous names require an explicit ID.
func (s *Service) profileLink(tx *sql.Tx, kind, id, name, parent string) (string, error) {
	name = strings.TrimSpace(name)
	if id != "" {
		var current, org string
		err := tx.QueryRow(`SELECT name,coalesce(organization_id,'') FROM entity WHERE id=? AND kind=? AND deleted=0 AND redirect_to IS NULL`, id, kind).Scan(&current, &org)
		if err != nil {
			return "", err
		}
		if org != parent || name != "" && !strings.EqualFold(current, name) {
			return "", errors.New("profile link does not match name or organization")
		}
		return id, nil
	}
	if !required(name, 512) || strings.ContainsRune(name, 0) {
		return "", errors.New("invalid profile link name")
	}
	rows, err := tx.Query(`SELECT id FROM entity WHERE kind=? AND organization_id IS nullif(?,'') AND name=? COLLATE NOCASE AND deleted=0 AND redirect_to IS NULL LIMIT 2`, kind, parent, name)
	if err != nil {
		return "", err
	}
	ids, err := collect(rows, func(row *sql.Rows) (v string, err error) { err = row.Scan(&v); return })
	if err != nil {
		return "", err
	}
	switch len(ids) {
	case 1:
		return ids[0], nil
	case 0:
		ref, err := s.next(tx, Ref{}, "entity")
		if err != nil {
			return "", err
		}
		if _, err = tx.Exec("INSERT INTO entity(id,revision,kind,name,organization_id) VALUES(?,1,?,?,nullif(?,''))", ref.ID, kind, name, parent); err != nil {
			return "", err
		}
		return ref.ID, s.refreshIndex(tx, ref)
	default:
		return "", errors.New("ambiguous profile link: select an entity by ID")
	}
}

func (s *Service) resolveAffiliation(tx *sql.Tx, a *Affiliation) (err error) {
	a.OrganizationID, err = s.profileLink(tx, "organization", a.OrganizationID, a.OrganizationName, "")
	if err != nil {
		return err
	}
	if a.DepartmentID != "" || strings.TrimSpace(a.DepartmentName) != "" {
		a.DepartmentID, err = s.profileLink(tx, "team", a.DepartmentID, a.DepartmentName, a.OrganizationID)
		if err != nil {
			return err
		}
	}
	// Names are always read from the referenced rows, never part of identity.
	a.OrganizationName, a.DepartmentName = "", ""
	a.Title = strings.TrimSpace(a.Title)
	a.ValidFrom, err = date(a.ValidFrom, "")
	if err != nil {
		return err
	}
	a.ValidTo, err = date(a.ValidTo, "")
	if err != nil || a.ValidTo != "" && a.ValidTo <= a.ValidFrom {
		return errors.New("invalid affiliation interval")
	}
	return nil
}

func (s *Service) replaceProfile(tx *sql.Tx, d EntityDraft) error {
	id := d.Ref.ID
	if strings.ContainsRune(d.Bio, 0) {
		return errors.New("invalid bio")
	}
	if d.Affiliations != nil {
		if len(d.Affiliations) > 0 && d.Kind != "person" {
			return errors.New("affiliations require a person")
		}
		if _, err := tx.Exec("DELETE FROM entity_affiliation WHERE entity_id=?", id); err != nil {
			return err
		}
		seen := map[Affiliation]bool{}
		for _, a := range d.Affiliations {
			if err := s.resolveAffiliation(tx, &a); err != nil {
				return err
			}
			if seen[a] {
				continue
			}
			seen[a] = true
			if _, err := tx.Exec("INSERT INTO entity_affiliation VALUES(?,?,nullif(?,''),?,?,?,?,?)", id, a.OrganizationID, a.DepartmentID, a.Title, a.IsCurrent, a.ValidFrom, a.ValidTo, a.Note); err != nil {
				return err
			}
		}
	}
	if d.Tags != nil {
		if _, err := tx.Exec("DELETE FROM entity_tag WHERE entity_id=?", id); err != nil {
			return err
		}
		for _, tag := range d.Tags {
			tag = strings.TrimSpace(tag)
			if tag == "" || strings.ContainsRune(tag, 0) {
				return errors.New("invalid tag")
			}
			if _, err := tx.Exec("INSERT INTO entity_tag VALUES(?,?) ON CONFLICT DO NOTHING", id, tag); err != nil {
				return err
			}
		}
	}
	if d.Contacts != nil {
		if _, err := tx.Exec("DELETE FROM entity_contact WHERE entity_id=?", id); err != nil {
			return err
		}
		for _, c := range d.Contacts {
			switch c.Kind {
			case "phone", "email", "wechat", "dingtalk", "feishu", "url", "other":
			default:
				return errors.New("invalid contact kind")
			}
			c.Value = strings.TrimSpace(c.Value)
			if c.Value == "" || strings.ContainsRune(c.Value, 0) {
				return errors.New("invalid contact value")
			}
			if _, err := tx.Exec("INSERT INTO entity_contact VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING", id, c.Kind, c.Value, strings.TrimSpace(c.Label), c.IsPrimary); err != nil {
				return err
			}
		}
	}
	if d.Attributes != nil {
		if _, err := tx.Exec("DELETE FROM entity_attribute WHERE entity_id=?", id); err != nil {
			return err
		}
		for _, a := range d.Attributes {
			a.Key = strings.TrimSpace(a.Key)
			a.Value = strings.TrimSpace(a.Value)
			if a.Key == "" || a.Value == "" || strings.ContainsRune(a.Key, 0) || strings.ContainsRune(a.Value, 0) {
				return errors.New("invalid attribute")
			}
			if _, err := tx.Exec("INSERT INTO entity_attribute VALUES(?,?,?,?) ON CONFLICT DO NOTHING", id, a.Key, a.Value, a.Note); err != nil {
				return err
			}
		}
	}
	return nil
}

// Repoint dependents on merge, or refresh their names on rename. Invalidate
// stale forms and rebuild both indexes in the same transaction as the change.
func (s *Service) updateDependents(tx *sql.Tx, kind, from, to string) error {
	if kind != "team" && kind != "organization" {
		return nil
	}
	column := "organization_id"
	if kind == "team" {
		column = "department_id"
	}
	rows, err := tx.Query(`SELECT id FROM entity WHERE organization_id=? AND deleted=0 AND redirect_to IS NULL
 UNION SELECT a.entity_id FROM entity_affiliation a JOIN entity e ON e.id=a.entity_id WHERE a.`+column+`=? AND e.deleted=0 AND e.redirect_to IS NULL`, from, from)
	if err != nil {
		return err
	}
	ids, err := collect(rows, func(row *sql.Rows) (v string, err error) { err = row.Scan(&v); return })
	if err != nil {
		return err
	}
	if from != to {
		if _, err = tx.Exec("UPDATE entity SET organization_id=? WHERE organization_id=?", to, from); err != nil {
			return err
		}
		if _, err = tx.Exec("UPDATE entity_affiliation SET "+column+"=? WHERE "+column+"=?", to, from); err != nil {
			return err
		}
	}
	for _, id := range ids {
		if from != to {
			if _, err = tx.Exec(`DELETE FROM entity_affiliation WHERE entity_id=? AND rowid NOT IN (
 SELECT min(rowid) FROM entity_affiliation WHERE entity_id=? GROUP BY organization_id,department_id,title,is_current,valid_from,valid_to,note)`, id, id); err != nil {
				return err
			}
		}
		if _, err = tx.Exec("UPDATE entity SET revision=revision+1 WHERE id=?", id); err != nil {
			return err
		}
		if err = s.refreshIndex(tx, Ref{Kind: "entity", ID: id}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) mergeProfile(tx *sql.Tx, src, dst Entity) error {
	if err := s.loadProfile(tx, &src); err != nil {
		return err
	}
	if err := s.loadProfile(tx, &dst); err != nil {
		return err
	}
	if src.OrganizationID != "" {
		if dst.OrganizationID != "" && dst.OrganizationID != src.OrganizationID {
			return errors.New("cannot merge teams across organizations")
		}
		dst.OrganizationID = src.OrganizationID
	}
	if src.Bio != "" && src.Bio != dst.Bio {
		if dst.Bio != "" {
			dst.Bio += "\n\n"
		}
		dst.Bio += src.Bio
	}
	dst.Tags = append(dst.Tags, src.Tags...)
	dst.Contacts = append(dst.Contacts, src.Contacts...)
	dst.Attributes = append(dst.Attributes, src.Attributes...)
	dst.Affiliations = append(dst.Affiliations, src.Affiliations...)
	if _, err := tx.Exec("UPDATE entity SET bio=?,organization_id=nullif(?,'') WHERE id=?", dst.Bio, dst.OrganizationID, dst.Ref.ID); err != nil {
		return err
	}
	if err := s.replaceProfile(tx, dst.EntityDraft); err != nil {
		return err
	}
	return s.updateDependents(tx, src.Kind, src.Ref.ID, dst.Ref.ID)
}
