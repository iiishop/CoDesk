package workspace

import (
	"database/sql"
	"errors"
)

type CommitmentDraft struct {
	Ref        Ref             `json:"ref"`
	PromisorID string          `json:"promisorId"`
	PromiseeID string          `json:"promiseeId"`
	ExchangeID string          `json:"exchangeId"`
	Body       string          `json:"body"`
	DueAt      string          `json:"dueAt"`
	Status     string          `json:"status"`
	Evidence   *EvidenceAnchor `json:"evidence"`
	Completion *EvidenceAnchor `json:"completion"`
}

type Commitment struct {
	CommitmentDraft
	EvidenceID           string `json:"evidenceId"`
	CompletionEvidenceID string `json:"completionEvidenceId"`
}

type CommitmentQuery struct {
	PersonID  string `json:"personId"`
	Direction string `json:"direction"`
	OpenOnly  bool   `json:"openOnly"`
	OverdueAt string `json:"overdueAt"`
}

func (s *Service) SaveCommitment(draft CommitmentDraft) (out Commitment, err error) {
	defer s.signalReminder()
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.saveCommitment(tx, draft); return err })
	return
}

func (s *Service) saveCommitment(tx *sql.Tx, draft CommitmentDraft) (Commitment, error) {
	ref, err := s.next(tx, draft.Ref, "commitment")
	if err != nil {
		return Commitment{}, err
	}
	promisor, err := s.entity(tx, draft.PromisorID)
	if err != nil {
		return Commitment{}, err
	}
	promisee, err := s.entity(tx, draft.PromiseeID)
	if err != nil {
		return Commitment{}, err
	}
	if promisor.Kind != "person" || promisee.Kind != "person" || promisor.Ref.ID == promisee.Ref.ID || !required(draft.Body, 8192) {
		return Commitment{}, errors.New("commitment requires distinct people and content")
	}
	if draft.ExchangeID != "" {
		if _, err := s.exchange(tx, draft.ExchangeID); err != nil {
			return Commitment{}, err
		}
	}
	draft.Ref, draft.PromisorID, draft.PromiseeID = ref, promisor.Ref.ID, promisee.Ref.ID
	draft.DueAt, err = date(draft.DueAt, "")
	if err != nil {
		return Commitment{}, err
	}
	out := Commitment{CommitmentDraft: draft}
	previous := ""
	if ref.Revision > 1 {
		err = tx.QueryRowContext(s.ctx, `SELECT status,coalesce(evidence_id,''),coalesce(completion_evidence_id,'')
			FROM commitment WHERE id=?`, ref.ID).Scan(&previous, &out.EvidenceID, &out.CompletionEvidenceID)
		if err != nil {
			return Commitment{}, err
		}
	}
	switch draft.Status {
	case "tentative", "agreed", "fulfilled", "cancelled":
	default:
		return Commitment{}, errors.New("invalid commitment status")
	}
	if (previous == "fulfilled" || previous == "cancelled") && draft.Status != previous {
		return Commitment{}, errors.New("terminal commitment state")
	}
	if (previous == "agreed" && draft.Status == "tentative") ||
		(draft.Status == "fulfilled" && previous != "agreed" && previous != "fulfilled") {
		return Commitment{}, errors.New("invalid commitment transition")
	}
	if draft.Evidence != nil {
		out.EvidenceID, err = s.recordEvidence(tx, *draft.Evidence)
		if err != nil {
			return Commitment{}, err
		}
	}
	if draft.Completion != nil {
		if draft.Status != "fulfilled" {
			return Commitment{}, errors.New("completion evidence requires fulfillment")
		}
		out.CompletionEvidenceID, err = s.recordEvidence(tx, *draft.Completion)
		if err != nil {
			return Commitment{}, err
		}
	}
	if draft.Status == "fulfilled" && out.CompletionEvidenceID == "" {
		return Commitment{}, errors.New("fulfillment requires completion evidence")
	}
	out.Evidence, out.Completion = nil, nil
	_, err = tx.ExecContext(s.ctx, `INSERT INTO commitment(id,revision,promisor_id,promisee_id,exchange_id,body,due_at,status,evidence_id,completion_evidence_id)
	 VALUES (?,?,?,?,nullif(?,''),?,?,?,nullif(?,''),nullif(?,'')) ON CONFLICT(id) DO UPDATE SET
	 revision=excluded.revision,promisor_id=excluded.promisor_id,promisee_id=excluded.promisee_id,exchange_id=excluded.exchange_id,
	 body=excluded.body,due_at=excluded.due_at,status=excluded.status,evidence_id=excluded.evidence_id,completion_evidence_id=excluded.completion_evidence_id`,
		ref.ID, ref.Revision, draft.PromisorID, draft.PromiseeID, draft.ExchangeID, draft.Body, draft.DueAt, draft.Status, out.EvidenceID, out.CompletionEvidenceID)
	if err != nil {
		return Commitment{}, err
	}
	return out, s.refreshIndex(tx, ref)
}

const commitmentRows = canonicalCTE + ` SELECT cm.id,cm.revision,p.canonical,e.canonical,
	coalesce(cm.exchange_id,''),cm.body,cm.due_at,cm.status,coalesce(cm.evidence_id,''),coalesce(cm.completion_evidence_id,'')
	FROM commitment cm JOIN canonical p ON p.original=cm.promisor_id JOIN canonical e ON e.original=cm.promisee_id WHERE cm.deleted=0`

func scanCommitment(row scanner) (c Commitment, err error) {
	c.Ref.Kind = "commitment"
	err = row.Scan(&c.Ref.ID, &c.Ref.Revision, &c.PromisorID, &c.PromiseeID, &c.ExchangeID, &c.Body, &c.DueAt, &c.Status, &c.EvidenceID, &c.CompletionEvidenceID)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return
}

func (s *Service) GetCommitment(id string) (out Commitment, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		out, err = scanCommitment(tx.QueryRowContext(s.ctx, commitmentRows+" AND cm.id=?", id))
		return err
	})
	return
}

func (s *Service) commitments(tx *sql.Tx, q CommitmentQuery, limit int) ([]Commitment, error) {
	switch q.Direction {
	case "", "outgoing", "incoming":
	default:
		return nil, errors.New("invalid commitment direction")
	}
	if q.Direction != "" && q.PersonID == "" {
		return nil, errors.New("direction requires person")
	}
	if q.PersonID != "" {
		e, err := s.entity(tx, q.PersonID)
		if err != nil {
			return nil, err
		}
		q.PersonID = e.Ref.ID
	}
	overdue, err := date(q.OverdueAt, "")
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(s.ctx, commitmentRows+`
	 AND (?='' OR (?<>'incoming' AND p.canonical=?) OR (?<>'outgoing' AND e.canonical=?))
	 AND (NOT ? OR cm.status IN ('tentative','agreed'))
	 AND (?='' OR (cm.status='agreed' AND cm.due_at<>'' AND cm.due_at<?))
	 ORDER BY cm.due_at='',cm.due_at,cm.id LIMIT ?`, q.PersonID, q.Direction, q.PersonID, q.Direction, q.PersonID, q.OpenOnly, overdue, overdue, limit)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (Commitment, error) { return scanCommitment(row) })
}

func (s *Service) ListCommitments(q CommitmentQuery) (out []Commitment, err error) {
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.commitments(tx, q, -1); return err })
	return
}
