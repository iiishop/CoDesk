package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

type FolderRow struct {
	ID     string `json:"id"`
	Parent string `json:"parent"`
	Name   string `json:"name"`
	Rev    int64  `json:"rev"`
}
type EntryRow struct {
	ID     string `json:"id"`
	Folder string `json:"folder"`
	Alias  string `json:"alias"`
	Rev    int64  `json:"rev"`
	Doc    string `json:"doc"`
}
type RecordFilter struct {
	Type   string `json:"type"`
	Query  string `json:"query"`
	Key    string `json:"key"`
	Value  string `json:"value"`
	Offset int    `json:"offset"`
}

func browse[T any](s *Service, query string, scan func(*sql.Rows) (T, error), args ...any) ([]T, error) {
	if s.db == nil {
		return nil, ErrNotFound
	}
	rows, e := s.db.QueryContext(s.ctx, query, args...)
	if e != nil {
		return nil, e
	}
	return collect(rows, scan)
}
func (s *Service) ListFolders() ([]FolderRow, error) {
	return browse(s, "SELECT id,coalesce(parent,''),name,rev FROM folder ORDER BY name,id", func(r *sql.Rows) (x FolderRow, e error) { e = r.Scan(&x.ID, &x.Parent, &x.Name, &x.Rev); return })
}
func (s *Service) ListEntries(folder string) ([]EntryRow, error) {
	return browse(s, "SELECT e.id,e.folder,e.alias,e.rev,e.doc FROM entry e JOIN document d ON d.id=e.doc WHERE d.deleted=0 AND (?1='' OR e.folder=?1) ORDER BY e.alias,e.id", scanEntry, folder)
}
func (s *Service) ListChunks(doc string, offset int) ([]Citation, error) {
	if offset < 0 {
		return nil, ErrConflict
	}
	return browse(s, "SELECT "+columns+" FROM current_chunk c WHERE c.doc=? ORDER BY c.seq LIMIT 32 OFFSET ?", func(r *sql.Rows) (Citation, error) { return readCitation(r) }, doc, offset)
}

type BatchSummary struct {
	ID        string `json:"batchId"`
	Rev       int64  `json:"rev"`
	Task      string `json:"task"`
	State     string `json:"state"`
	Digest    string `json:"digest"`
	ItemCount int    `json:"itemCount"`
}

func (s *Service) ListBatches(state string, offset int) ([]BatchSummary, error) {
	return s.batchSummaries(state, "", offset)
}
func (s *Service) BatchesByTask(task string) ([]BatchSummary, error) {
	if !required(task, 128) {
		return nil, ErrConflict
	}
	return s.batchSummaries("", task, 0)
}
func (s *Service) batchSummaries(state, task string, offset int) ([]BatchSummary, error) {
	if offset < 0 {
		return nil, ErrConflict
	}
	return browse(s, `SELECT id,task,rev,state,digest,(SELECT count(*) FROM proposal_item WHERE batch=b.id)
 FROM proposal_batch b WHERE (?1='' OR state=?1) AND (?2='' OR task=?2) ORDER BY rowid DESC LIMIT iif(?2='',50,-1) OFFSET ?3`, func(r *sql.Rows) (b BatchSummary, e error) {
		e = r.Scan(&b.ID, &b.Task, &b.Rev, &b.State, &b.Digest, &b.ItemCount)
		return
	}, state, task, offset)
}
func (s *Service) ListTypes() ([]BatchItem, error) {
	return browse(s, `SELECT t.id,t.key,t.definition,t.rev,
 (SELECT json_group_array(json_object('key',f.key,'kind',f.kind,'required',json(case when required then 'true' else 'false' end),'options',json(f.enum_values))) FROM field_def f WHERE f.type_id=t.id AND f.v=t.rev),
 (SELECT json_group_array(normalized) FROM type_alias a WHERE a.type_id=t.id)
 FROM knowledge_type t WHERE t.state='active' ORDER BY t.key`, func(r *sql.Rows) (i BatchItem, e error) {
		i.Kind = "knowledge_type"
		var fields, aliases string
		if e = r.Scan(&i.ID, &i.Title, &i.Body, &i.Base, &fields, &aliases); e == nil {
			e = errors.Join(json.Unmarshal([]byte(fields), &i.Fields), json.Unmarshal([]byte(aliases), &i.Aliases))
		}
		return
	})
}
func (s *Service) ListRecords(f RecordFilter) ([]BatchItem, error) {
	if f.Offset < 0 || len(f.Query) > 256 || f.Key == "" && f.Value != "" {
		return nil, ErrConflict
	}
	return browse(s, `SELECT r.id,r.type_id,r.title,r.body_md,r.attrs,r.rev FROM knowledge_record r JOIN knowledge_type t ON t.id=r.type_id
 WHERE r.state='active' AND t.state='active' AND (?1='' OR r.type_id=?1)
 AND (?2='' OR instr(lower(r.title||' '||r.body_md||' '||t.key),lower(?2)) OR EXISTS(SELECT 1 FROM field_value v WHERE v.record_id=r.id AND v.rev=r.rev AND instr(lower(v.value),lower(?2))))
 AND (?3='' OR EXISTS(SELECT 1 FROM field_value v WHERE v.record_id=r.id AND v.rev=r.rev AND v.key=?3 AND v.value=?4))
 ORDER BY r.rowid DESC LIMIT 50 OFFSET ?5`, func(r *sql.Rows) (i BatchItem, e error) {
		i.Kind = "knowledge_record"
		var attrs string
		if e = r.Scan(&i.ID, &i.Type, &i.Title, &i.Body, &attrs, &i.Base); e == nil {
			e = json.Unmarshal([]byte(attrs), &i.Values)
		}
		return
	}, f.Type, f.Query, f.Key, f.Value, f.Offset)
}

type BatchEdit struct {
	Carrier   string            `json:"carrier,omitempty"`
	Operation string            `json:"operationId"`
	ID        string            `json:"batchId"`
	Rev       int64             `json:"rev"`
	Digest    string            `json:"digest"`
	Item      string            `json:"itemId"`
	Title     string            `json:"title"`
	Body      string            `json:"body"`
	Text      map[string]string `json:"text,omitempty"`
}

// The desktop may change prose and scalar values, never identities, evidence,
// dependency edges or the stored inverse. A new digest requires fresh review.
func (s *Service) EditBatch(q BatchEdit) (Batch, error) {
	return s.command("desktop-edit", q.Operation, q, func(tx *sql.Tx) (Batch, error) {
		b, e := loadBatch(tx, q.ID)
		if e != nil {
			return b, e
		}
		raw, e := json.Marshal(b.Items)
		if e != nil || b.State != "pending" || b.Rev != q.Rev || sum(raw) != q.Digest || b.Digest != q.Digest || !logical(q.Title) || len(q.Body) > 4096 {
			return b, ErrConflict
		}
		for j := range b.Items {
			i := &b.Items[j]
			if i.ID != q.Item {
				continue
			}
			if i.Kind == "assignment" || i.Kind == "compensation" || i.Kind == "knowledge_type" && strings.TrimSpace(q.Body) == "" {
				return b, ErrConflict
			}
			if q.Carrier != "" {
				if i.Source == nil || q.Carrier != "exchange" && q.Carrier != "document" {
					return b, ErrConflict
				}
				i.Kind = q.Carrier
			}
			if i.Kind == "entity" && i.Title != q.Title {
				return b, ErrConflict
			}
			if i.Source != nil {
				if !required(q.Body, 4096) {
					return b, ErrConflict
				}
				i.Markdown = ""
				if i.Kind == "document" {
					i.Markdown = q.Body
				}
			}
			if i.Kind == "claim" && i.Value != "" {
				if !required(q.Body, 4096) {
					return b, ErrConflict
				}
				if i.Predicate == "position" {
					original, ok := captureSource(b)
					if !ok || applicantRole(original.Source.Body, q.Body) {
						return b, ErrConflict
					}
					// Keep the denormalized profile title and its fact in one reviewed digest.
					for _, person := range b.Items {
						if person.Profile == nil || i.SubjectID != "@"+person.ID {
							continue
						}
						for k, a := range person.Profile.Affiliations {
							if a.Title == i.Value {
								person.Profile.Affiliations[k].Title = q.Body
							}
						}
						if e = updateProposalItem(tx, b.ID, person); e != nil {
							return b, e
						}
					}
				}
				i.Value = q.Body
			}
			if i.Kind == "entity" {
				i.Profile.Bio = q.Body
			}
			i.Title = q.Title
			i.Body = q.Body
			for k, text := range q.Text {
				v, ok := i.Values[k]
				if !ok || v.Ref != nil || !required(text, 4096) {
					return b, ErrConflict
				}
				v.Text = text
				i.Values[k] = v
			}
			if i.Kind == "knowledge_record" && i.Before == nil {
				if e = bindRecord(tx, i); e != nil {
					return b, e
				}
			}
			if e = validateProposal(tx, b.Items); e != nil {
				return b, e
			}
			if e = updateProposalItem(tx, b.ID, *i); e != nil {
				return b, e
			}
			raw, e = json.Marshal(b.Items)
			if e != nil {
				return b, e
			}
			if _, e = tx.Exec("UPDATE proposal_batch SET digest=?,rev=rev+1 WHERE id=?", sum(raw), b.ID); e != nil {
				return b, e
			}
			return loadBatch(tx, b.ID)
		}
		return b, ErrNotFound
	})
}

// Check proposals without creating business rows. References to earlier type
// drafts are resolved against the same ordered batch as ReviewBatch.
func validateProposal(tx *sql.Tx, items []BatchItem) error {
	schemas := map[string][]Field{}
	names := map[string]bool{}
	for _, i := range items {
		switch i.Kind {
		case "entity", "exchange", "document", "claim", "commitment":
			if err := validateCore(tx, i); err != nil {
				return err
			}
		case "entry":
			var ok bool
			if e := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM entry e JOIN folder f ON f.id=? WHERE e.id=? AND e.rev=?)", i.Folder, i.Entry, i.Base).Scan(&ok); e != nil {
				return e
			}
			if !ok {
				return ErrConflict
			}
		case "knowledge_type":
			if !required(i.Body, 4096) || len(i.Fields) == 0 || len(i.Fields) > 32 {
				return ErrConflict
			}
			for _, name := range append([]string{i.Title}, i.Aliases...) {
				matches, e := suggest(tx, name)
				if e != nil {
					return e
				}
				if !logical(name) || names[normalized(name)] || len(matches) > 0 && matches[0].Match != "candidate" {
					return ErrConflict
				}
				names[normalized(name)] = true
			}
			keys := map[string]bool{}
			for _, f := range i.Fields {
				if !logical(f.Key) || keys[f.Key] || !validOptions(f) {
					return ErrConflict
				}
				switch f.Kind {
				case "text", "number", "date", "boolean", "enum", "object":
				default:
					return ErrConflict
				}
				keys[f.Key] = true
			}
			schemas["@"+i.ID] = i.Fields
		case "knowledge_record":
			fields, ok := schemas[i.Type]
			if !ok {
				var e error
				fields, e = typeFields(tx, i.Type)
				if e != nil {
					return e
				}
			}
			n := 0
			for _, f := range fields {
				v, ok := i.Values[f.Key]
				if !ok && !f.Required {
					continue
				}
				if !ok || v.Layer != "fact" && v.Layer != "inference" {
					return ErrConflict
				}
				if _, e := fieldText(tx, f, v); e != nil {
					return e
				}
				if _, e := valueCitation(tx, v, false); e != nil {
					return e
				}
				n++
			}
			if n == 0 || n != len(i.Values) {
				return ErrConflict
			}
		case "object_link":
			if i.Link == nil {
				return ErrConflict
			}
		default:
			return ErrConflict
		}
	}
	return nil
}

func scanEntry(r *sql.Rows) (x EntryRow, e error) {
	e = r.Scan(&x.ID, &x.Folder, &x.Alias, &x.Rev, &x.Doc)
	return
}

func updateProposalItem(tx *sql.Tx, batch string, i BatchItem) error {
	data, e := json.Marshal(i)
	if e != nil {
		return e
	}
	_, e = tx.Exec("UPDATE proposal_item SET payload=? WHERE batch=? AND id=?", string(data), batch, i.ID)
	return e
}
