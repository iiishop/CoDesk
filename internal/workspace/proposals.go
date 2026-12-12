package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

type modelCommitment struct {
	PromisorID string `json:"promisorId"`
	PromiseeID string `json:"promiseeId"`
	Body       string `json:"body"`
	Status     string `json:"status"`
	DueAt      string `json:"dueAt"`
	Quote      string `json:"quote"`
}

type modelClaim struct {
	SubjectID string `json:"subjectId"`
	ObjectID  string `json:"objectId"`
	ProjectID string `json:"projectId"`
	Predicate string `json:"predicate"`
	Layer     string `json:"layer"`
	ValidFrom string `json:"validFrom"`
	ValidTo   string `json:"validTo"`
	Quote     string `json:"quote"`
}

type modelResult struct {
	Commitments []modelCommitment `json:"commitments"`
	Claims      []modelClaim      `json:"claims"`
	Title       string            `json:"title"`
	Markdown    string            `json:"markdown"`
}

type ProposalContent struct {
	Claim      *ClaimDraft      `json:"claim"`
	Commitment *CommitmentDraft `json:"commitment"`
	Document   *DocumentDraft   `json:"document"`
}

type Proposal struct {
	ProposalContent
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	Kind     string `json:"kind"`
	State    string `json:"state"`
	Result   Ref    `json:"result"`
}

type ProposalDecision struct {
	ID          string           `json:"id"`
	Revision    int64            `json:"revision"`
	Decision    string           `json:"decision"`
	OperationID string           `json:"operationId"`
	Edit        *ProposalContent `json:"edit"`
}

func (a *Agent) complete(run *AgentRun, epoch, text string) error {
	var output modelResult
	clean := strings.TrimSpace(text)
	if strings.HasPrefix(clean, "```json\n") && strings.HasSuffix(clean, "```") {
		clean = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(clean, "```json\n"), "```"))
	}
	if !strings.HasPrefix(clean, "{") || json.Unmarshal([]byte(clean), &output) != nil {
		return errors.New("model did not return a valid proposal response")
	}
	return a.s.transaction(func(tx *sql.Tx) error {
		source, err := a.active(tx, run.ID, run.Revision, epoch, "running")
		if err != nil {
			return err
		}
		list := []Proposal{}
		switch run.Kind {
		case "meeting_brief":
			if err := a.checkBriefDeps(tx, run.ID); err != nil {
				return err
			}
			list = append(list, Proposal{Kind: "document", ProposalContent: ProposalContent{
				Document: &DocumentDraft{Title: output.Title, Markdown: output.Markdown},
			}})
		case "extract":
			if output.Claims == nil && output.Commitments == nil {
				return errors.New("model response did not include proposal lists")
			}
			if len(output.Commitments) > 12 || len(output.Claims) > 12 {
				return errors.New("model returned too many candidates")
			}
			for _, c := range output.Commitments {
				draft := CommitmentDraft{PromisorID: c.PromisorID, PromiseeID: c.PromiseeID, Body: c.Body, Status: c.Status, DueAt: c.DueAt,
					Evidence: &EvidenceAnchor{Source: source, Quote: c.Quote}}
				if source.Kind == "exchange" {
					draft.ExchangeID = source.ID
				}
				list = append(list, Proposal{Kind: "commitment", ProposalContent: ProposalContent{Commitment: &draft}})
			}
			for _, c := range output.Claims {
				draft := ClaimDraft{SubjectID: c.SubjectID, ObjectID: c.ObjectID, ProjectID: c.ProjectID, Predicate: c.Predicate, Layer: c.Layer,
					Status: "confirmed", ValidFrom: c.ValidFrom, ValidTo: c.ValidTo, Evidence: []EvidenceAnchor{{Source: source, Quote: c.Quote}}}
				list = append(list, Proposal{Kind: "claim", ProposalContent: ProposalContent{Claim: &draft}})
			}
		}
		for _, p := range list {
			p.ID, p.Revision, p.State = rand.Text(), 1, "pending"
			if err := a.validateProposal(tx, run.ID, source, p); err != nil {
				run.InvalidProposals++
				continue
			}
			payload, err := json.Marshal(p.ProposalContent)
			if err != nil {
				return err
			}
			_, err = tx.ExecContext(a.s.ctx, `INSERT INTO agent_proposal(id,run_id,revision,kind,payload,state)
				VALUES (?,?,?,?,?,'pending')`, p.ID, run.ID, p.Revision, p.Kind, string(payload))
			if err != nil {
				return err
			}
			run.Proposals = append(run.Proposals, p)
		}
		if len(list) > 0 && len(run.Proposals) == 0 {
			return errors.New("model produced no proposals with valid evidence or content")
		}
		_, err = tx.ExecContext(a.s.ctx, "UPDATE agent_run SET state='ready' WHERE id=?", run.ID)
		return err
	})
}

func (a *Agent) checkBriefDeps(tx *sql.Tx, run string) error {
	rows, err := tx.QueryContext(a.s.ctx, "SELECT kind,id,revision FROM agent_run_source WHERE run_id=?", run)
	if err != nil {
		return err
	}
	refs, err := collect(rows, func(row *sql.Rows) (r Ref, err error) { err = row.Scan(&r.Kind, &r.ID, &r.Revision); return })
	if err != nil {
		return err
	}
	for _, ref := range refs {
		if err := asConflict(a.s.check(tx, ref)); err != nil {
			return err
		}
	}
	return nil
}

func (a *Agent) checkEntities(tx *sql.Tx, run string, ids ...string) error {
	for _, id := range ids {
		if id == "" {
			continue
		}
		ref := Ref{Kind: "entity", ID: id}
		err := tx.QueryRowContext(a.s.ctx, "SELECT revision FROM agent_run_source WHERE run_id=? AND kind='entity' AND id=?", run, id).Scan(&ref.Revision)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.New("entity was outside the source context")
		}
		if err != nil {
			return err
		}
		if err := asConflict(a.s.check(tx, ref)); err != nil {
			return err
		}
	}
	return nil
}

func (a *Agent) validateProposal(tx *sql.Tx, run string, source Ref, p Proposal) error {
	checkAnchor := func(anchor EvidenceAnchor) error {
		if anchor.Source != source || (anchor.Quote == "" && anchor.EndByte <= anchor.StartByte) {
			return errors.New("proposal requires evidence from the pinned source")
		}
		_, _, err := a.s.locateEvidence(tx, anchor)
		return err
	}
	switch p.Kind {
	case "claim":
		d := p.Claim
		if d == nil || p.Commitment != nil || p.Document != nil || d.Supersedes != (Ref{}) || d.ReplaceMode != "" ||
			d.Status != "confirmed" || d.SubjectID == "" || d.ObjectID == "" || d.SubjectID == d.ObjectID || d.Value != "" ||
			(d.Predicate != "reports_to" && d.Predicate != "collaborates_with") || len(d.Evidence) != 1 {
			return errors.New("proposal must remain an evidence-backed relationship addition")
		}
		if d.Predicate == "collaborates_with" && (d.ProjectID == "" || d.ValidTo == "") ||
			d.Predicate == "reports_to" && d.ProjectID != "" {
			return errors.New("proposal has invalid reporting or project scope")
		}
		switch d.Layer {
		case "fact", "observation", "inference", "hypothesis":
		default:
			return errors.New("invalid claim layer")
		}
		from, err := date(d.ValidFrom, "")
		if err != nil {
			return err
		}
		to, err := date(d.ValidTo, "")
		if err != nil || (to != "" && from != "" && to <= from) {
			return errors.New("invalid claim interval")
		}
		if err := a.checkEntities(tx, run, d.SubjectID, d.ObjectID, d.ProjectID); err != nil {
			return err
		}
		return checkAnchor(d.Evidence[0])
	case "commitment":
		d := p.Commitment
		expectedExchange := ""
		if source.Kind == "exchange" {
			expectedExchange = source.ID
		}
		if d == nil || p.Claim != nil || p.Document != nil || d.Ref != (Ref{}) || d.ExchangeID != expectedExchange ||
			(d.Status != "agreed" && d.Status != "tentative") || d.Evidence == nil || d.Completion != nil ||
			d.PromisorID == "" || d.PromiseeID == "" || d.PromisorID == d.PromiseeID || !required(d.Body, 8192) {
			return errors.New("proposal must remain an evidence-backed commitment addition")
		}
		if _, err := date(d.DueAt, ""); err != nil {
			return err
		}
		if err := a.checkEntities(tx, run, d.PromisorID, d.PromiseeID); err != nil {
			return err
		}
		return checkAnchor(*d.Evidence)
	case "document":
		d := p.Document
		if d == nil || p.Claim != nil || p.Commitment != nil || d.Ref != (Ref{}) || source.Kind != "entity" ||
			!required(d.Title, 512) || !required(d.Markdown, MaxMarkdown) {
			return errors.New("brief must be saved as a new Markdown document")
		}
		return a.checkBriefDeps(tx, run)
	default:
		return errors.New("unsupported proposal type")
	}
}

func (a *Agent) apply(tx *sql.Tx, run string, source Ref, p Proposal) (Ref, error) {
	if err := a.validateProposal(tx, run, source, p); err != nil {
		return Ref{}, err
	}
	switch p.Kind {
	case "claim":
		out, err := a.s.saveClaim(tx, *p.Claim)
		return out.Ref, err
	case "commitment":
		out, err := a.s.saveCommitment(tx, *p.Commitment)
		return out.Ref, err
	default: // validateProposal permits only the three cases above.
		out, err := a.s.saveDocument(tx, *p.Document)
		return out.Ref, err
	}
}

const proposalColumns = "id,revision,kind,state,result_kind,result_id,result_revision,payload"

func scanProposal(row scanner) (p Proposal, err error) {
	var payload string
	err = row.Scan(&p.ID, &p.Revision, &p.Kind, &p.State, &p.Result.Kind, &p.Result.ID, &p.Result.Revision, &payload)
	if err == nil {
		err = json.Unmarshal([]byte(payload), &p.ProposalContent)
	}
	return
}

func (a *Agent) ListActiveProposals() (out []Proposal, err error) {
	out = []Proposal{}
	bridge := a.bridge()
	if bridge == nil || !bridge.Alive() || a.s.db == nil {
		return out, nil
	}
	err = a.s.transaction(func(tx *sql.Tx) error {
		var id string
		var revision int64
		err := tx.QueryRowContext(a.s.ctx, `SELECT r.id,r.revision FROM agent_run r JOIN active_agent_run a ON r.id=a.run_id
				WHERE r.state='ready'`).Scan(&id, &revision)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = a.active(tx, id, revision, bridge.Epoch(), "ready"); err != nil {
			if errors.Is(err, ErrConflict) {
				return nil
			}
			return err
		}
		rows, err := tx.QueryContext(a.s.ctx, "SELECT "+proposalColumns+" FROM agent_proposal WHERE run_id=? ORDER BY rowid", id)
		if err != nil {
			return err
		}
		out, err = collect(rows, func(row *sql.Rows) (Proposal, error) { return scanProposal(row) })
		return err
	})
	return
}

func (a *Agent) Decide(d ProposalDecision) (out Proposal, err error) {
	defer a.s.signalReminder()
	if !required(d.OperationID, 128) || d.Revision < 1 || (d.Decision != "accept" && d.Decision != "reject") || (d.Decision == "reject" && d.Edit != nil) {
		return out, errors.New("invalid proposal decision")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	err = a.s.transaction(func(tx *sql.Tx) error {
		out, err = scanProposal(tx.QueryRowContext(a.s.ctx, "SELECT "+proposalColumns+" FROM agent_proposal WHERE id=?", d.ID))
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if out.State != "pending" {
			var operation, decision, applied string
			var revision int64
			err := tx.QueryRowContext(a.s.ctx, "SELECT operation_id,decision,revision,applied_payload FROM agent_audit WHERE proposal_id=?", d.ID).
				Scan(&operation, &decision, &revision, &applied)
			if err != nil {
				return err
			}
			if operation != d.OperationID || d.Decision != decision || revision != d.Revision {
				return ErrConflict
			}
			if applied != "" {
				return json.Unmarshal([]byte(applied), &out.ProposalContent)
			}
			return nil
		}
		if d.Revision != out.Revision {
			return ErrConflict
		}
		bridge := a.bridge()
		if bridge == nil || !bridge.Alive() {
			return ErrConflict
		}
		var run string
		var runRevision int64
		err := tx.QueryRowContext(a.s.ctx, `SELECT r.id,r.revision FROM agent_run r JOIN agent_proposal p ON p.run_id=r.id WHERE p.id=?`, d.ID).
			Scan(&run, &runRevision)
		if err != nil {
			return err
		}
		source, err := a.active(tx, run, runRevision, bridge.Epoch(), "ready")
		if err != nil {
			return err
		}
		applied := ""
		out.State = "rejected"
		if d.Decision == "accept" {
			if d.Edit != nil {
				out.ProposalContent = *d.Edit
			}
			out.Result, err = a.apply(tx, run, source, out)
			if err != nil {
				return err
			}
			data, err := json.Marshal(out.ProposalContent)
			if err != nil {
				return err
			}
			applied, out.State = string(data), "accepted"
		}
		result, err := tx.ExecContext(a.s.ctx, `UPDATE agent_proposal SET state=?,revision=revision+1,result_kind=?,result_id=?,result_revision=?
			WHERE id=? AND revision=? AND state='pending'`, out.State, out.Result.Kind, out.Result.ID, out.Result.Revision, d.ID, d.Revision)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return ErrConflict
		}
		_, err = tx.ExecContext(a.s.ctx, "INSERT INTO agent_audit VALUES (?,?,?,?,?,?,?)", d.ID, run, d.OperationID, d.Revision, d.Decision, applied, now())
		if err != nil {
			return err
		}
		out.Revision++
		if out.State == "accepted" && out.Result.Kind == "document" {
			return reconcileEmbeddingState(a.s.ctx, tx)
		}
		return nil
	})
	return
}
