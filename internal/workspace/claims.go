package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
)

type ClaimDraft struct {
	SubjectID   string           `json:"subjectId"`
	Predicate   string           `json:"predicate"`
	ObjectID    string           `json:"objectId"`
	Value       string           `json:"value"`
	ProjectID   string           `json:"projectId"`
	Layer       string           `json:"layer"`
	Status      string           `json:"status"`
	ValidFrom   string           `json:"validFrom"`
	ValidTo     string           `json:"validTo"`
	Supersedes  Ref              `json:"supersedes"`
	ReplaceMode string           `json:"replaceMode"`
	Evidence    []EvidenceAnchor `json:"evidence"`
}

type Claim struct {
	ClaimDraft
	Ref          Ref             `json:"ref"`
	RecordedAt   string          `json:"recordedAt"`
	ChangedAt    string          `json:"changedAt,omitempty"`
	EvidenceRefs []ClaimEvidence `json:"evidenceRefs"`
}

type ClaimEvidence struct {
	ID     string `json:"id"`
	Stance string `json:"stance"`
}

type ClaimQuery struct {
	EntityID       string `json:"entityId"`
	Predicate      string `json:"predicate"`
	ValidAt        string `json:"validAt"`
	KnownAt        string `json:"knownAt"`
	IncludeHistory bool   `json:"includeHistory"`
}

func (s *Service) SaveClaim(draft ClaimDraft) (out Claim, err error) {
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.saveClaim(tx, draft); return err })
	return
}

func (s *Service) saveClaim(tx *sql.Tx, draft ClaimDraft) (Claim, error) {
	subject, err := s.entity(tx, draft.SubjectID)
	if err != nil {
		return Claim{}, err
	}
	draft.SubjectID = subject.Ref.ID
	var object Entity
	if draft.ObjectID != "" {
		object, err = s.entity(tx, draft.ObjectID)
		if err != nil {
			return Claim{}, err
		}
		draft.ObjectID = object.Ref.ID
	}
	if (draft.ObjectID != "") == (draft.Value != "") || len(draft.Value) > 4096 || len(draft.Evidence) == 0 || len(draft.Evidence) > 20 {
		return Claim{}, errors.New("claim requires one object or value and supporting evidence")
	}
	stamp := now()
	fallback := stamp
	if len(draft.Evidence) > 0 && draft.Evidence[0].Source.Kind == "conversation_message" && strings.HasPrefix(draft.Evidence[0].Source.ID, "chat:") {
		fallback = ""
	}
	draft.ValidFrom, err = date(draft.ValidFrom, fallback)
	if err != nil {
		return Claim{}, err
	}
	draft.ValidTo, err = date(draft.ValidTo, "")
	if err != nil || (draft.ValidTo != "" && draft.ValidTo <= draft.ValidFrom) {
		return Claim{}, errors.New("invalid claim interval")
	}
	if draft.ProjectID != "" {
		project, err := s.entity(tx, draft.ProjectID)
		if err != nil {
			return Claim{}, err
		}
		if project.Kind != "project" {
			return Claim{}, errors.New("claim project must be a project entity")
		}
		draft.ProjectID = project.Ref.ID
	}
	switch draft.Predicate {
	case "reports_to", "collaborates_with":
		if subject.Kind != "person" || object.Kind != "person" || subject.Ref.ID == object.Ref.ID {
			return Claim{}, errors.New("relationship requires two distinct people")
		}
		if draft.Predicate == "collaborates_with" && (draft.ProjectID == "" || draft.ValidTo == "") {
			return Claim{}, errors.New("collaboration requires a project and a valid end date")
		}
		if draft.Predicate == "reports_to" && draft.ProjectID != "" {
			return Claim{}, errors.New("formal reporting is independent of project collaboration")
		}
	case "knows_about", "responsible_for", "preference", "decision", "position", "works_at", "interview":
	default:
		return Claim{}, errors.New("unsupported claim predicate")
	}
	switch draft.Layer {
	case "fact", "observation", "inference", "hypothesis":
	default:
		return Claim{}, errors.New("invalid claim layer")
	}
	switch draft.Status {
	case "confirmed", "pending", "rejected":
	default:
		return Claim{}, errors.New("invalid claim status")
	}
	if draft.Supersedes.ID != "" {
		if err := s.replaceClaim(tx, draft, stamp); err != nil {
			return Claim{}, err
		}
	} else if draft.ReplaceMode != "" {
		return Claim{}, errors.New("replacement requires a claim reference")
	}
	if draft.Predicate == "reports_to" && draft.Status == "confirmed" {
		var overlaps bool
		err := tx.QueryRowContext(s.ctx, canonicalCTE+` SELECT EXISTS(SELECT 1 FROM claim cl JOIN canonical c ON c.original=cl.subject_id
		 WHERE c.canonical=? AND cl.predicate='reports_to' AND cl.deleted=0 AND cl.status='confirmed' AND cl.changed_status<>'superseded'
		 AND (?='' OR cl.valid_from<?) AND (coalesce(nullif(cl.closed_valid_to,''),nullif(cl.valid_to,'')) IS NULL
		 OR coalesce(nullif(cl.closed_valid_to,''),cl.valid_to)>?))`, draft.SubjectID, draft.ValidTo, draft.ValidTo, draft.ValidFrom).Scan(&overlaps)
		if err != nil {
			return Claim{}, err
		}
		if overlaps {
			return Claim{}, errors.New("overlapping reporting periods require an explicit replacement")
		}
	}
	ref := Ref{Kind: "claim", ID: rand.Text(), Revision: 1}
	_, err = tx.ExecContext(s.ctx, `INSERT INTO claim(id,revision,subject_id,predicate,object_id,value,project_id,layer,status,
		valid_from,valid_to,recorded_at,supersedes_id) VALUES (?,?,?,?,nullif(?,''),?,nullif(?,''),?,?,?,?,?,nullif(?,''))`,
		ref.ID, ref.Revision, draft.SubjectID, draft.Predicate, draft.ObjectID, draft.Value, draft.ProjectID, draft.Layer, draft.Status, draft.ValidFrom, draft.ValidTo, stamp, draft.Supersedes.ID)
	if err != nil {
		return Claim{}, err
	}
	out := Claim{ClaimDraft: draft, Ref: ref, RecordedAt: stamp, EvidenceRefs: []ClaimEvidence{}}
	out.Evidence = nil
	for _, anchor := range draft.Evidence {
		id, err := s.recordEvidence(tx, anchor)
		if err != nil {
			return Claim{}, err
		}
		stance := anchor.Stance
		if stance == "" {
			stance = "support"
		}
		switch stance {
		case "support", "contradict":
		default:
			return Claim{}, errors.New("invalid evidence stance")
		}
		result, err := tx.ExecContext(s.ctx, "INSERT OR IGNORE INTO claim_evidence VALUES (?,?,?)", ref.ID, id, stance)
		if err != nil {
			return Claim{}, err
		}
		if n, err := result.RowsAffected(); err != nil {
			return Claim{}, err
		} else if n > 0 {
			out.EvidenceRefs = append(out.EvidenceRefs, ClaimEvidence{id, stance})
		}
	}
	return out, nil
}

func (s *Service) replaceClaim(tx *sql.Tx, draft ClaimDraft, stamp string) error {
	ref := draft.Supersedes
	if ref.Kind != "claim" {
		return errors.New("invalid superseded claim reference")
	}
	if err := s.check(tx, ref); err != nil {
		return err
	}
	var subject, predicate, from, to, status, changed string
	err := tx.QueryRowContext(s.ctx, `SELECT subject_id,predicate,valid_from,valid_to,status,changed_at FROM claim WHERE id=?`, ref.ID).
		Scan(&subject, &predicate, &from, &to, &status, &changed)
	if err != nil {
		return err
	}
	e, err := s.entity(tx, subject)
	if err != nil {
		return err
	}
	if draft.SubjectID != e.Ref.ID || draft.Predicate != predicate || changed != "" {
		return ErrConflict
	}
	var closed, revised string
	switch draft.ReplaceMode {
	case "transition":
		if draft.Status != "confirmed" || status != "confirmed" || draft.ValidFrom <= from || (to != "" && draft.ValidFrom > to) {
			return errors.New("transition requires a confirmed successor and a later effective date within the preceding interval")
		}
		closed = draft.ValidFrom
	case "correction":
		if draft.Status == "pending" {
			return errors.New("correction requires a decision")
		}
		revised = "superseded"
	default:
		return errors.New("invalid claim replacement mode")
	}
	_, err = tx.ExecContext(s.ctx, "UPDATE claim SET revision=revision+1,changed_at=?,changed_status=?,closed_valid_to=? WHERE id=?", stamp, revised, closed, ref.ID)
	return err
}

func (s *Service) ClaimTimeline(q ClaimQuery) (out []Claim, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		valid, e := date(q.ValidAt, now())
		if e != nil {
			return e
		}
		known, e := date(q.KnownAt, now())
		if e != nil {
			return e
		}
		id := q.EntityID
		if id != "" {
			entity, e := s.entity(tx, id)
			if e != nil {
				return e
			}
			id = entity.Ref.ID
		}
		rows, e := tx.QueryContext(s.ctx, canonicalCTE+`,
			view AS (SELECT cl.*,coalesce(sub.canonical,cl.subject_id) AS subject,coalesce(obj.canonical,cl.object_id,'') AS object,
			CASE WHEN cl.changed_at<>'' AND cl.changed_at<=? AND cl.changed_status<>'' THEN cl.changed_status ELSE cl.status END AS effective_status,
			CASE WHEN cl.changed_at<>'' AND cl.changed_at<=? AND cl.closed_valid_to<>'' THEN cl.closed_valid_to ELSE cl.valid_to END AS effective_to,
			CASE WHEN cl.changed_at<>'' AND cl.changed_at<=? THEN cl.changed_at ELSE '' END AS effective_changed_at
			FROM claim cl JOIN canonical sub ON sub.original=cl.subject_id LEFT JOIN canonical obj ON obj.original=cl.object_id
			WHERE cl.deleted=0 AND cl.recorded_at<=?)
			SELECT id,revision,subject,predicate,object,value,coalesce(project_id,''),layer,effective_status,valid_from,effective_to,recorded_at,
			effective_changed_at,coalesce(supersedes_id,'') FROM view WHERE (?='' OR predicate=?) AND (?='' OR subject=? OR object=?)
			AND (? OR (effective_status='confirmed' AND valid_from<=? AND (effective_to='' OR effective_to>?)))
			ORDER BY valid_from DESC,recorded_at DESC,id`, known, known, known, known, q.Predicate, q.Predicate, id, id, id, q.IncludeHistory, valid, valid)
		if e != nil {
			return e
		}
		out, e = collect(rows, func(row *sql.Rows) (c Claim, err error) {
			c.Ref.Kind = "claim"
			err = row.Scan(&c.Ref.ID, &c.Ref.Revision, &c.SubjectID, &c.Predicate, &c.ObjectID, &c.Value, &c.ProjectID, &c.Layer, &c.Status,
				&c.ValidFrom, &c.ValidTo, &c.RecordedAt, &c.ChangedAt, &c.Supersedes.ID)
			if c.Supersedes.ID != "" {
				c.Supersedes.Kind = "claim"
			}
			return
		})
		if e != nil {
			return e
		}
		for i := range out {
			rows, e := tx.QueryContext(s.ctx, "SELECT evidence_id,stance FROM claim_evidence WHERE claim_id=? ORDER BY evidence_id,stance", out[i].Ref.ID)
			if e != nil {
				return e
			}
			out[i].EvidenceRefs, e = collect(rows, func(row *sql.Rows) (a ClaimEvidence, err error) { err = row.Scan(&a.ID, &a.Stance); return })
			if e != nil {
				return e
			}
		}
		return nil
	})
	return
}
