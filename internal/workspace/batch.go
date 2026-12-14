package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/events/journal"
	"sort"
	"strings"
)

type Field struct {
	Options  []string `json:"options,omitempty"`
	Key      string   `json:"key"`
	Kind     string   `json:"kind"`
	Required bool     `json:"required"`
}
type Value struct {
	Ref   *Ref   `json:"ref,omitempty"`
	Text  string `json:"text"`
	Layer string `json:"layer"`
	Chunk string `json:"chunkId"`
	Hash  string `json:"quoteHash"`
}
type BatchItem struct {
	Assignment   *AssignmentRow   `json:"assignment,omitempty"`
	Profile      *EntityDraft     `json:"profile,omitempty"`
	Participants []string         `json:"participants,omitempty"`
	OccurredAt   string           `json:"occurredAt,omitempty"`
	Context      string           `json:"context,omitempty"`
	Markdown     string           `json:"markdown,omitempty"`
	SubjectID    string           `json:"subjectId,omitempty"`
	Predicate    string           `json:"predicate,omitempty"`
	ObjectID     string           `json:"objectId,omitempty"`
	Value        string           `json:"value,omitempty"`
	Layer        string           `json:"layer,omitempty"`
	ValidFrom    string           `json:"validFrom,omitempty"`
	ValidTo      string           `json:"validTo,omitempty"`
	PromisorID   string           `json:"promisorId,omitempty"`
	PromiseeID   string           `json:"promiseeId,omitempty"`
	DueAt        string           `json:"dueAt,omitempty"`
	Reason       string           `json:"reason,omitempty"`
	Source       *Citation        `json:"source,omitempty"`
	References   []Ref            `json:"references,omitempty"`
	PriorClaim   *Claim           `json:"priorClaim,omitempty"`
	Target       string           `json:"target,omitempty"`
	Before       *RecordSnapshot  `json:"before,omitempty"`
	Link         *LinkDraft       `json:"link,omitempty"`
	Current      string           `json:"current,omitempty"`
	ID           string           `json:"id"`
	Kind         string           `json:"kind"`
	Title        string           `json:"title"`
	Body         string           `json:"body"`
	Fields       []Field          `json:"fields,omitempty"`
	Aliases      []string         `json:"aliases,omitempty"`
	Type         string           `json:"type,omitempty"`
	Values       map[string]Value `json:"values,omitempty"`
	Depends      []string         `json:"depends,omitempty"`
	Entry        string           `json:"entry,omitempty"`
	Folder       string           `json:"folder,omitempty"`
	Base         int64            `json:"baseRev,omitempty"`
}
type Batch struct {
	AssignmentSource *AssignmentSource         `json:"assignmentSource,omitempty"`
	BlockedBy        []Ref                     `json:"blockedBy,omitempty"`
	Applied          map[string]Ref            `json:"applied,omitempty"`
	Citations        map[string]Citation       `json:"citations,omitempty"`
	Restores         map[string]RestorePreview `json:"restores,omitempty"`
	Resolutions      map[string]string         `json:"resolutions,omitempty"`
	Latest           map[string]RecordSnapshot `json:"latest,omitempty"`
	ID               string                    `json:"batchId"`
	Rev              int64                     `json:"rev"`
	Task             string                    `json:"task"`
	State            string                    `json:"state"`
	Digest           string                    `json:"digest"`
	Items            []BatchItem               `json:"items"`
	Skipped          []string                  `json:"skipped"`
	Compensation     string                    `json:"compensation,omitempty"`
}
type StageRequest struct {
	Task      string     `json:"task"`
	Operation string     `json:"operationId"`
	ID        string     `json:"batchId"`
	Rev       int64      `json:"rev"`
	Item      *BatchItem `json:"item,omitempty"`
	Body      string     `json:"body,omitempty"`
}
type Review struct {
	Resolutions map[string]string `json:"resolutions,omitempty"`
	Operation   string            `json:"operationId"`
	ID          string            `json:"batchId"`
	Rev         int64             `json:"rev"`
	Digest      string            `json:"digest"`
	Action      string            `json:"action"`
	Skip        []string          `json:"skip"`
}

func loadBatch(tx *sql.Tx, id string) (b Batch, err error) {
	err = tx.QueryRow("SELECT id,task,rev,state,digest FROM proposal_batch WHERE id=?", id).Scan(&b.ID, &b.Task, &b.Rev, &b.State, &b.Digest)
	if err != nil {
		return
	}
	rows, e := tx.Query("SELECT payload,decision FROM proposal_item WHERE batch=? ORDER BY ordinal", id)
	if e != nil {
		return b, e
	}
	b.Items, err = collect(rows, func(r *sql.Rows) (item BatchItem, e error) {
		var raw, decision string
		if e = r.Scan(&raw, &decision); e != nil {
			return
		}
		e = json.Unmarshal([]byte(raw), &item)
		if outcome, choice, ok := strings.Cut(decision, ":"); ok {
			if b.Resolutions == nil {
				b.Resolutions = map[string]string{}
			}
			b.Resolutions[item.ID] = choice
			decision = outcome
		}
		if decision == "skipped" {
			b.Skipped = append(b.Skipped, item.ID)
		}
		return
	})
	if err == nil && len(b.Items) > 0 && b.Items[0].Kind == "assignment" {
		src, e := readAssignmentSource(tx.QueryRow(sourceQuery+"WHERE a.batch=?", b.ID))
		if e != nil {
			return b, e
		}
		b.AssignmentSource = &src
	}
	if err == nil && b.State == "applied" {
		b.Applied, err = appliedRefs(tx, b)
		if err == nil {
			err = tx.QueryRow("SELECT coalesce((SELECT id FROM proposal_batch WHERE caused_by=? AND state IN ('draft','pending') ORDER BY rowid DESC LIMIT 1),'')", id).Scan(&b.Compensation)
		}
	}
	return
}
func (s *Service) ShowBatch(id string) (out Batch, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		out, err = loadBatch(tx, id)
		if err != nil {
			return err
		}
		return s.projectBatch(tx, &out)
	})
	return
}
func (s *Service) command(principal, op string, request any, fn func(*sql.Tx) (Batch, error)) (b Batch, err error) {
	if !required(op, 128) {
		return b, errors.New("operation required")
	}
	raw, err := json.Marshal(request)
	if err != nil || len(raw) > 65536 {
		return b, errors.New("command too large")
	}
	digest := sum(raw)
	err = s.transaction(func(tx *sql.Tx) error {
		var prior, result string
		e := tx.QueryRow("SELECT digest,result FROM command_receipt WHERE principal=? AND operation=?", principal, op).Scan(&prior, &result)
		if e == nil {
			if prior != digest {
				return ErrConflict
			}
			return json.Unmarshal([]byte(result), &b)
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		b, e = fn(tx)
		if e != nil {
			return e
		}
		payload, e := json.Marshal(b)
		if e != nil {
			return e
		}
		_, e = tx.Exec("INSERT INTO command_receipt VALUES(?,?,?,?)", principal, op, digest, string(payload))
		return e
	})
	return
}
func (s *Service) Stage(action string, q StageRequest) (Batch, error) {
	return s.command("local-stage", q.Operation, []any{action, q}, func(tx *sql.Tx) (Batch, error) {
		if q.Item != nil && (q.Item.Assignment != nil || coreItem(q.Item.Kind) || hasCaptureFields(*q.Item) || usesMessage(*q.Item)) {
			return Batch{}, ErrConflict
		}
		return stage(tx, action, q)
	})
}
func stage(tx *sql.Tx, action string, q StageRequest) (Batch, error) {
	var b Batch
	if !required(q.Task, 128) {
		return b, errors.New("task required")
	}
	if action == "draft save" {
		if !required(q.Body, 32000) {
			return b, errors.New("invalid draft")
		}
		b.Task = q.Task
		b.State = "draft"
		e := tx.QueryRow(`INSERT INTO local_draft VALUES(?,1,?) ON CONFLICT(task) DO UPDATE SET rev=rev+1,body=excluded.body WHERE rev=? RETURNING rev`, q.Task, q.Body, q.Rev).Scan(&b.Rev)
		if errors.Is(e, sql.ErrNoRows) || e == nil && b.Rev != q.Rev+1 {
			return b, ErrConflict
		}
		return b, e
	}
	if action == "proposal begin" && q.Rev == 0 && q.ID == "" {
		id := rand.Text()
		if _, e := tx.Exec("INSERT INTO proposal_batch VALUES(?,?,'local-stage',1,'draft','',NULL)", id, q.Task); e != nil {
			return b, e
		}
		return loadBatch(tx, id)
	}
	b, e := loadBatch(tx, q.ID)
	if e != nil {
		return b, e
	}
	if b.Rev != q.Rev || b.Task != q.Task || b.State != "draft" {
		return b, ErrConflict
	}
	switch action {
	case "proposal stage":
		if q.Item == nil || !logical(q.Item.ID) || !logical(q.Item.Title) || len(b.Items) >= 64 {
			return b, errors.New("invalid item")
		}
		local := *q.Item
		i := &local
		if !coreItem(i.Kind) && i.Kind != "knowledge_type" && i.Kind != "knowledge_record" && i.Kind != "entry" && i.Kind != "object_link" {
			return b, errors.New("unsupported item")
		}
		if i.Before != nil || i.Target != "" && i.Kind != "knowledge_record" && i.Kind != "entity" || i.Current != "" || len(b.Items) > 0 && b.Items[0].Kind == "compensation" {
			return b, ErrConflict
		}
		if i.Kind == "knowledge_record" {
			if e = bindRecord(tx, i); e != nil {
				return b, e
			}
		}
		i.Depends = append([]string(nil), i.Depends...)
		add := func(id string) {
			if strings.HasPrefix(id, "@") {
				i.Depends = append(i.Depends, id[1:])
			}
		}
		add(i.Type)
		// Participants are optional. Skipping a proposed person removes that
		// association without discarding the user's original words.
		if i.Source == nil {
			for _, r := range entityRefs(*i) {
				add(r)
			}
		}
		if i.Kind == "claim" || i.Kind == "commitment" || usesMessage(*i) {
			for _, other := range b.Items {
				if other.Source != nil {
					i.Depends = append(i.Depends, other.ID)
				}
			}
		}
		if i.Link != nil {
			add(i.Link.Source.ID)
			add(i.Link.Target.ID)
		}
		for _, v := range i.Values {
			if v.Ref != nil {
				add(v.Ref.ID)
			}
		}
		sort.Strings(i.Depends)
		for _, dep := range i.Depends {
			found := false
			for _, it := range b.Items {
				if it.ID == dep {
					found = true
				}
			}
			if !found {
				return b, errors.New("stage dependencies first")
			}
		}
		raw, e := json.Marshal(i)
		if e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO proposal_item VALUES(?,?,?,?,'pending')", q.ID, i.ID, len(b.Items), string(raw)); e != nil {
			return b, e
		}
		b.Items = append(b.Items, *i)
	case "proposal submit":
		if len(b.Items) == 0 {
			return b, errors.New("empty batch")
		}
		b.State = "pending"
	default:
		return b, errors.New("command denied")
	}
	raw, e := json.Marshal(b.Items)
	if e != nil {
		return b, e
	}
	if _, e = tx.Exec("UPDATE proposal_batch SET rev=rev+1,state=?,digest=? WHERE id=?", b.State, sum(raw), b.ID); e != nil {
		return b, e
	}
	return loadBatch(tx, b.ID)
}
func (s *Service) ReviewBatch(q Review) (Batch, error) {
	defer s.signalReminder()
	return s.command("desktop", q.Operation, q, func(tx *sql.Tx) (Batch, error) {
		b, e := loadBatch(tx, q.ID)
		if e != nil {
			return b, e
		}
		payload, e := json.Marshal(b.Items)
		if e != nil {
			return b, e
		}
		if b.Rev != q.Rev || b.Digest != q.Digest || sum(payload) != b.Digest {
			return b, ErrConflict
		}
		if len(q.Resolutions) > 0 && q.Action != "apply" {
			return b, ErrConflict
		}
		if q.Action == "revert" && b.State == "applied" {
			return s.undo(tx, b, nil)
		}
		if b.State != "pending" || q.Action != "apply" && q.Action != "reject" {
			return b, ErrConflict
		}
		if q.Action == "apply" && len(b.Items) > 0 && b.Items[0].Kind == "compensation" {
			if len(q.Skip) != 0 || len(q.Resolutions) > 0 {
				return b, ErrConflict
			}
			var origin string
			if e = tx.QueryRow("SELECT caused_by FROM proposal_batch WHERE id=? AND principal='desktop'", b.ID).Scan(&origin); e != nil {
				return b, e
			}
			original, e := loadBatch(tx, origin)
			if e != nil {
				return b, e
			}
			if original.State != "applied" {
				return b, ErrConflict
			}
			return s.undo(tx, original, &b)
		}
		if b.AssignmentSource != nil && q.Action == "apply" {
			return s.applyAssignment(tx, b, q)
		}
		skip := map[string]bool{}
		for _, id := range q.Skip {
			found := false
			for _, it := range b.Items {
				if it.ID == id {
					found = true
					break
				}
			}
			if !found || skip[id] || q.Action != "apply" {
				return b, ErrConflict
			}
			skip[id] = true
		}
		if q.Action == "apply" {
			if e = checkNameReview(tx, b); e != nil {
				return b, e
			}
			if e = s.checkChatApproval(tx, b.ID); e != nil {
				return b, e
			}
			if e = resolveChoices(b.Items, skip, q.Resolutions); e != nil {
				return b, e
			}
			// Check all external heads before the first in-batch revision bump.
			for _, i := range b.Items {
				if !skip[i.ID] {
					for _, r := range i.References {
						if e = checkReference(tx, r); e != nil {
							return b, e
						}
					}
				}
				if i.Source != nil && skip[i.ID] {
					return b, ErrConflict
				}
			}
		}
		state := "applied"
		if q.Action == "reject" {
			state = "rejected"
		}
		if _, e = tx.Exec("SAVEPOINT review"); e != nil {
			return b, e
		}
		event, e := journal.BatchEvent(tx, b.ID, b.Rev+1, state, b.Digest)
		if e != nil {
			return b, e
		}
		ids := map[string]string{}
		for _, i := range b.Items {
			for _, dep := range i.Depends {
				if skip[dep] {
					skip[i.ID] = true
				}
			}
			decision := state
			target := i.ID
			if skip[i.ID] {
				decision = "skipped"
			} else if state == "applied" {
				i = selectedCapture(i, b.Items, skip)
				target, e = s.applyItem(tx, b, event, i, ids, q.Resolutions[i.ID])
				if errors.Is(e, ErrConflict) {
					if _, e = tx.Exec("ROLLBACK TO review"); e != nil {
						return b, e
					}
					state = "conflicted"
					break
				}
				if e != nil {
					return b, e
				}
				ids[i.ID] = target
			}
			if e = journal.BatchTrace(tx, event, i.Kind, target, decision); e != nil {
				return b, e
			}
			if choice := q.Resolutions[i.ID]; choice != "" {
				decision += ":" + choice
			}
			if _, e = tx.Exec("UPDATE proposal_item SET decision=? WHERE batch=? AND id=?", decision, b.ID, i.ID); e != nil {
				return b, e
			}
		}
		if state == "applied" {
			if e = s.linkCapture(tx, b, event, ids); e != nil {
				return b, e
			}
		}
		if _, e = tx.Exec("UPDATE proposal_batch SET state=?,rev=rev+1 WHERE id=?", state, b.ID); e != nil {
			return b, e
		}
		return loadBatch(tx, b.ID)
	})
}
