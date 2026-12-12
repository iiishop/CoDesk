package workspace

import (
	"database/sql"
	"errors"
	"strings"
)

type Alias struct {
	Text      string `json:"text"`
	Scope     string `json:"scope"`
	Source    string `json:"source"`
	ValidFrom string `json:"validFrom"`
	ValidTo   string `json:"validTo"`
}

type EntityDraft struct {
	Ref              Ref           `json:"ref"`
	Kind             string        `json:"kind"`
	Name             string        `json:"name"`
	Aliases          []Alias       `json:"aliases"`
	Bio              string        `json:"bio"`
	Tags             []string      `json:"tags"`
	OrganizationID   string        `json:"organizationId"`
	OrganizationName string        `json:"organizationName"`
	Affiliations     []Affiliation `json:"affiliations"`
	Contacts         []Contact     `json:"contacts"`
	Attributes       []Attribute   `json:"attributes"`
}

type Entity struct {
	EntityDraft
	RedirectTo string `json:"redirectTo"`
}

// One row per live original ID, mapped to the end of its redirect chain.
const canonicalCTE = `WITH RECURSIVE redirects(original,current,next) AS (
 SELECT id,id,redirect_to FROM entity WHERE deleted=0
 UNION ALL SELECT r.original,e.id,e.redirect_to FROM redirects r JOIN entity e ON e.id=r.next WHERE e.deleted=0
), canonical AS (SELECT original,current AS canonical FROM redirects WHERE next IS NULL)`

const entityColumns = "id,revision,kind,name,coalesce(redirect_to,'')"

func scanEntity(row scanner) (e Entity, err error) {
	e.Ref.Kind = "entity"
	err = row.Scan(&e.Ref.ID, &e.Ref.Revision, &e.Kind, &e.Name, &e.RedirectTo)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return
}

func (s *Service) entity(tx *sql.Tx, id string) (Entity, error) {
	return scanEntity(tx.QueryRowContext(s.ctx, canonicalCTE+" SELECT "+entityColumns+
		" FROM entity WHERE id=(SELECT canonical FROM canonical WHERE original=?)", id))
}

// Existing merges keep aliases on the original IDs. Read and replace the
// same logical profile, including every earlier step in a redirect chain.
const aliasOwnersCTE = `WITH RECURSIVE originals(id) AS (
 SELECT ? UNION ALL SELECT e.id FROM entity e JOIN originals o ON e.redirect_to=o.id WHERE e.deleted=0
)`

func (s *Service) aliases(tx *sql.Tx, id string) ([]Alias, error) {
	rows, err := tx.QueryContext(s.ctx, aliasOwnersCTE+`
 SELECT DISTINCT alias,scope,source,valid_from,valid_to
 FROM entity_alias JOIN originals ON originals.id=entity_id ORDER BY alias,scope,source,valid_from,valid_to`, id)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (a Alias, err error) {
		err = row.Scan(&a.Text, &a.Scope, &a.Source, &a.ValidFrom, &a.ValidTo)
		return
	})
}

func (s *Service) ResolveEntity(id string) (out Entity, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		out, err = s.entity(tx, id)
		if err != nil {
			return err
		}
		return s.loadProfile(tx, &out)
	})
	return
}

func (s *Service) ListEntities(kind string) (out []Entity, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(s.ctx, "SELECT "+entityColumns+" FROM entity WHERE deleted=0 AND redirect_to IS NULL AND (?='' OR kind=?) ORDER BY name,id", kind, kind)
		if err != nil {
			return err
		}
		out, err = collect(rows, func(row *sql.Rows) (Entity, error) { return scanEntity(row) })
		if err != nil {
			return err
		}
		for i := range out {
			if err = s.loadProfile(tx, &out[i]); err != nil {
				return err
			}
		}
		return nil
	})
	return
}

func (s *Service) SaveEntity(draft EntityDraft) (out Entity, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		var saveErr error
		out, saveErr = s.saveEntity(tx, draft)
		return saveErr
	})
	if err != nil {
		return Entity{}, err
	}
	return out, nil
}

// saveEntity joins the caller's transaction so a later failed write can roll
// back the draft, auto-created links, version changes and both search indexes.
func (s *Service) saveEntity(tx *sql.Tx, draft EntityDraft) (Entity, error) {
	if !required(draft.Name, 512) || strings.ContainsRune(draft.Name, 0) {
		return Entity{}, errors.New("invalid entity name")
	}
	switch draft.Kind {
	case "person", "organization", "team", "project", "topic":
	default:
		return Entity{}, errors.New("invalid entity kind")
	}
	ref, err := s.next(tx, draft.Ref, "entity")
	if err != nil {
		return Entity{}, err
	}
	draft.Name = strings.TrimSpace(draft.Name)
	var former string
	if ref.Revision > 1 {
		e, err := s.entity(tx, ref.ID)
		if err != nil {
			return Entity{}, err
		}
		if e.Ref.ID != ref.ID || e.Kind != draft.Kind {
			return Entity{}, errors.New("entity was merged or its kind changed")
		}
		former = e.Name
	}
	if draft.OrganizationID != "" || strings.TrimSpace(draft.OrganizationName) != "" {
		if draft.Kind != "team" {
			return Entity{}, errors.New("only a team has a parent organization")
		}
		draft.OrganizationID, err = s.profileLink(tx, "organization", draft.OrganizationID, draft.OrganizationName, "")
		if err != nil {
			return Entity{}, err
		}
	}
	if draft.Kind == "team" && ref.Revision > 1 {
		var conflict bool
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM entity_affiliation a JOIN entity e ON e.id=a.entity_id WHERE a.department_id=? AND a.organization_id<>? AND e.deleted=0 AND e.redirect_to IS NULL)", ref.ID, draft.OrganizationID).Scan(&conflict); err != nil {
			return Entity{}, err
		}
		if conflict {
			return Entity{}, errors.New("team organization conflicts with existing affiliations")
		}
	}
	_, err = tx.ExecContext(s.ctx, `INSERT INTO entity(id,revision,kind,name,bio,organization_id) VALUES (?,?,?,?,?,nullif(?,''))
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,name=excluded.name,
            bio=excluded.bio,organization_id=excluded.organization_id`, ref.ID, ref.Revision, draft.Kind, draft.Name, draft.Bio, draft.OrganizationID)
	if err != nil {
		return Entity{}, err
	}
	if draft.Aliases != nil {
		if _, err = tx.ExecContext(s.ctx, aliasOwnersCTE+`
        DELETE FROM entity_alias WHERE entity_id IN originals AND scope<>'former_name'`, ref.ID); err != nil {
			return Entity{}, err
		}
	}
	if former != "" && former != draft.Name {
		if err = s.updateDependents(tx, draft.Kind, ref.ID, ref.ID); err != nil {
			return Entity{}, err
		}
		if _, err = tx.ExecContext(s.ctx, "INSERT OR IGNORE INTO entity_alias VALUES (?,?,?,'former_name','rename','','')", ref.ID, former, strings.ToLower(former)); err != nil {
			return Entity{}, err
		}
	}
	for _, a := range draft.Aliases {
		if a.Scope == "former_name" {
			continue
		}
		if !required(a.Text, 512) {
			return Entity{}, errors.New("invalid alias")
		}
		a.Text = strings.TrimSpace(a.Text)
		a.ValidFrom, err = date(a.ValidFrom, "")
		if err != nil {
			return Entity{}, err
		}
		a.ValidTo, err = date(a.ValidTo, "")
		if err != nil || (a.ValidTo != "" && a.ValidTo <= a.ValidFrom) {
			return Entity{}, errors.New("invalid alias interval")
		}
		_, err = tx.ExecContext(s.ctx, "INSERT INTO entity_alias VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING", ref.ID, a.Text, strings.ToLower(a.Text), a.Scope, a.Source, a.ValidFrom, a.ValidTo)
		if err != nil {
			return Entity{}, err
		}
	}
	draft.Ref = ref
	if err = s.replaceProfile(tx, draft); err != nil {
		return Entity{}, err
	}
	out := Entity{EntityDraft: draft}
	if err = s.loadProfile(tx, &out); err != nil {
		return Entity{}, err
	}
	return out, s.refreshIndex(tx, ref)
}

func (s *Service) MergeEntities(source, target Ref) (out Entity, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		if source.Kind != "entity" || target.Kind != "entity" || source.ID == target.ID {
			return errors.New("invalid entity merge")
		}
		for _, ref := range []Ref{source, target} {
			if err := s.check(tx, ref); err != nil {
				return err
			}
		}
		origin, err := s.entity(tx, source.ID)
		if err != nil {
			return err
		}
		dest, err := s.entity(tx, target.ID)
		if err != nil {
			return err
		}
		if origin.Ref != source || dest.Ref != target || origin.Kind != dest.Kind {
			return errors.New("merge requires distinct canonical entities of the same kind")
		}
		if origin.Kind == "person" {
			if err := s.checkMergedReporting(tx, source.ID, target.ID); err != nil {
				return err
			}
		}
		if err = s.mergeProfile(tx, origin, dest); err != nil {
			return err
		}
		if _, err = tx.ExecContext(s.ctx, "UPDATE entity SET redirect_to=?,revision=revision+1 WHERE id=?", target.ID, source.ID); err != nil {
			return err
		}
		if _, err = tx.ExecContext(s.ctx, "UPDATE entity SET revision=revision+1 WHERE id=?", target.ID); err != nil {
			return err
		}
		if _, err = tx.ExecContext(s.ctx, "INSERT OR IGNORE INTO entity_alias VALUES (?,?,?,'former_name','merge','','')", source.ID, origin.Name, strings.ToLower(origin.Name)); err != nil {
			return err
		}
		if err = s.refreshIndex(tx, source); err != nil {
			return err
		}
		out, err = s.entity(tx, target.ID)
		if err != nil {
			return err
		}
		if out.Kind == "organization" {
			if err = mergeOrganizationRelations(tx, source.ID, out); err != nil {
				return err
			}
		}
		if err = s.loadProfile(tx, &out); err != nil {
			return err
		}
		return s.refreshIndex(tx, out.Ref)
	})
	return
}

func (s *Service) checkMergedReporting(tx *sql.Tx, source, target string) error {
	var selfReport, overlaps bool
	// All original IDs under either canonical person will share one subject.
	// In start order, comparing each period to the next start detects any overlap.
	err := tx.QueryRowContext(s.ctx, canonicalCTE+`,
		merging AS (SELECT original FROM canonical WHERE canonical IN (?,?)),
		reporting AS (
			SELECT cl.object_id, coalesce(nullif(cl.closed_valid_to,''),cl.valid_to) AS effective_to,
				lead(cl.valid_from) OVER (ORDER BY cl.valid_from,cl.id) AS next_start
			FROM claim cl JOIN merging m ON m.original=cl.subject_id
			WHERE cl.predicate='reports_to' AND cl.deleted=0
				AND cl.status='confirmed' AND cl.changed_status<>'superseded'
		)
		SELECT EXISTS(SELECT 1 FROM reporting WHERE object_id IN (SELECT original FROM merging)),
			EXISTS(SELECT 1 FROM reporting WHERE next_start IS NOT NULL
				AND (effective_to='' OR next_start<effective_to))`, source, target).Scan(&selfReport, &overlaps)
	if err != nil {
		return err
	}
	if selfReport {
		return errors.New("entity merge would create a self-reporting relationship")
	}
	if overlaps {
		return errors.New("entity merge would create overlapping confirmed reporting periods")
	}
	return nil
}
