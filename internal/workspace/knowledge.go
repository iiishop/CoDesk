package workspace

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/events/journal"
)

type TypeMatch struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Match string `json:"match"`
}

func normalized(v string) string { return strings.ToLower(strings.Join(strings.Fields(v), "")) }
func suggest(tx *sql.Tx, name string) ([]TypeMatch, error) {
	k := normalized(name)
	if k == "" {
		return nil, errors.New("type name required")
	}
	core := map[string]string{"人物": "entity", "人员": "entity", "团队": "entity", "关系": "claim", "承诺": "commitment", "文档": "document", "工作项": "work_item", "事件": "local_event"}
	for _, id := range core {
		if k == id {
			return []TypeMatch{{k, name, "core"}}, nil
		}
	}
	if id := core[k]; id != "" {
		return []TypeMatch{{id, name, "core"}}, nil
	}
	var m TypeMatch
	e := tx.QueryRow("SELECT t.id,t.key FROM type_alias a JOIN knowledge_type t ON t.id=a.type_id WHERE a.normalized=? AND t.state='active'", k).Scan(&m.ID, &m.Name)
	if e == nil {
		m.Match = "alias"
		return []TypeMatch{m}, nil
	}
	if !errors.Is(e, sql.ErrNoRows) {
		return nil, e
	}
	rows, e := tx.Query(`SELECT DISTINCT t.id,t.key FROM knowledge_type t JOIN field_def f ON t.id=f.type_id WHERE t.state='active' AND (instr(?,t.key)>0 OR instr(t.definition,?)>0 OR instr(?,f.key)>0) ORDER BY t.key LIMIT 8`, k, k, k)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(r *sql.Rows) (v TypeMatch, e error) { v.Match = "candidate"; e = r.Scan(&v.ID, &v.Name); return })
}
func (s *Service) SuggestType(name string) (out []TypeMatch, err error) {
	err = s.transaction(func(tx *sql.Tx) error { out, err = suggest(tx, name); return err })
	return
}
func validValue(k, v string) bool {
	switch k {
	case "text":
		return required(v, 4096)
	case "number":
		n, e := strconv.ParseFloat(v, 64)
		return e == nil && !math.IsNaN(n) && !math.IsInf(n, 0)
	case "date":
		_, e := time.Parse(time.DateOnly, v)
		return e == nil
	case "boolean":
		return v == "true" || v == "false"
	}
	return false
}
func createType(tx *sql.Tx, id string, i BatchItem) error {
	if !required(i.Body, 4096) || len(i.Fields) == 0 || len(i.Fields) > 32 {
		return ErrConflict
	}
	if _, e := tx.Exec("INSERT INTO knowledge_type VALUES(?,?,?,'active',1)", id, i.Title, i.Body); e != nil {
		return e
	}
	for _, name := range append([]string{i.Title}, i.Aliases...) {
		if !logical(name) {
			return ErrConflict
		}
		matches, e := suggest(tx, name)
		if e != nil {
			return e
		}
		if len(matches) > 0 && matches[0].Match != "candidate" {
			return ErrConflict
		}
		if _, e = tx.Exec("INSERT INTO type_alias VALUES(?,?)", normalized(name), id); e != nil {
			return e
		}
	}
	raw, e := json.Marshal(i.Fields)
	if e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO type_version VALUES(?,1,?)", id, sum(raw)); e != nil {
		return e
	}
	seen := map[string]bool{}
	for _, f := range i.Fields {
		if !logical(f.Key) || seen[f.Key] {
			return ErrConflict
		}
		seen[f.Key] = true
		switch f.Kind {
		case "text", "number", "date", "boolean":
		default:
			return ErrConflict
		}
		if _, e = tx.Exec("INSERT INTO field_def VALUES(?,1,?,?,?)", id, f.Key, f.Kind, f.Required); e != nil {
			return e
		}
	}
	return nil
}
func createRecord(tx *sql.Tx, id string, i BatchItem) error {
	rows, e := tx.Query("SELECT f.key,f.kind,f.required FROM field_def f JOIN knowledge_type t ON t.id=f.type_id WHERE t.state='active' AND t.id=? AND f.v=1", i.Type)
	if e != nil {
		return e
	}
	fields, e := collect(rows, func(r *sql.Rows) (f Field, e error) { e = r.Scan(&f.Key, &f.Kind, &f.Required); return })
	if e != nil {
		return e
	}
	if len(fields) == 0 || len(i.Values) == 0 {
		return ErrConflict
	}
	attrs, e := json.Marshal(i.Values)
	if e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO knowledge_record VALUES(?,?,1,?,?,?,1,'active')", id, i.Type, i.Title, i.Body, string(attrs)); e != nil {
		return e
	}
	n := 0
	for _, f := range fields {
		v, ok := i.Values[f.Key]
		if !ok {
			if f.Required {
				return ErrConflict
			}
			continue
		}
		if !validValue(f.Kind, v.Text) || v.Layer != "fact" && v.Layer != "inference" {
			return ErrConflict
		}
		c, e := readCitation(tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", v.Chunk))
		if errors.Is(e, sql.ErrNoRows) {
			return ErrConflict
		}
		if e != nil {
			return e
		}
		if c.QuoteHash != v.Hash {
			return ErrConflict
		}
		if _, e = tx.Exec("INSERT INTO field_value VALUES(?,1,?,?,?)", id, f.Key, v.Text, v.Layer); e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO evidence_ref VALUES(?,1,?,?,?,'support')", id, f.Key, v.Chunk, v.Hash); e != nil {
			return e
		}
		n++
	}
	if n != len(i.Values) {
		return ErrConflict
	}
	text := i.Title + " " + i.Body + " " + string(attrs)
	if _, e = tx.Exec("INSERT INTO record_fts VALUES(?,?)", id, text); e != nil {
		return e
	}
	_, e = tx.Exec("INSERT INTO index_job VALUES(?,1,?,'','embed')", id, sum([]byte(text)))
	return e
}
func applyItem(tx *sql.Tx, batch, event string, i BatchItem, ids map[string]string) (string, error) {
	id := rand.Text()
	before := "{}"
	base := int64(0)
	var e error
	switch i.Kind {
	case "knowledge_type":
		e = createType(tx, id, i)
	case "knowledge_record":
		if strings.HasPrefix(i.Type, "@") {
			i.Type = ids[i.Type[1:]]
		}
		e = createRecord(tx, id, i)
	case "entry":
		id = i.Entry
		base = i.Base
		e = tx.QueryRow("SELECT json_object('folder',folder,'alias',alias) FROM entry WHERE id=? AND rev=?", id, base).Scan(&before)
		if errors.Is(e, sql.ErrNoRows) {
			return "", ErrConflict
		}
		if e == nil {
			_, e = tx.Exec("UPDATE entry SET folder=?,alias=?,rev=rev+1 WHERE id=?", i.Folder, i.Title, id)
		}
	default:
		return "", ErrConflict
	}
	if e != nil {
		return "", e
	}
	raw, e := json.Marshal(i)
	if e != nil {
		return "", e
	}
	if _, e = tx.Exec("INSERT INTO object_version VALUES(?,?,?,?,?,'desktop',unixepoch(),?,?)", i.Kind, id, base+1, batch, i.ID, string(raw), sum(raw)); e != nil {
		return "", e
	}
	_, e = tx.Exec("INSERT INTO change_set VALUES(?,?,?,?,?,?,?,NULL)", event, i.ID, i.Kind, id, base, base+1, before)
	return id, e
}
func (s *Service) RecordHistory(id string) (out []string, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		rows, e := tx.Query("SELECT snapshot FROM object_version WHERE object=? ORDER BY rev DESC", id)
		if e != nil {
			return e
		}
		out, e = collect(rows, func(r *sql.Rows) (v string, e error) { e = r.Scan(&v); return })
		return e
	})
	return
}
func undo(tx *sql.Tx, b Batch) (Batch, error) {
	type delta struct {
		event, item, kind, id, inverse string
		rev                            int64
	}
	rows, e := tx.Query(`SELECT c.event_id,c.item,c.kind,c.object,c.inverse,c.to_rev FROM change_set c JOIN local_event l ON c.event_id=l.id WHERE l.subject_type='proposal_batch' AND l.subject_id=? AND l.outcome='applied' ORDER BY c.rowid DESC`, b.ID)
	if e != nil {
		return b, e
	}
	changes, e := collect(rows, func(r *sql.Rows) (d delta, e error) {
		e = r.Scan(&d.event, &d.item, &d.kind, &d.id, &d.inverse, &d.rev)
		return
	})
	if e != nil {
		return b, e
	}
	for _, d := range changes {
		var conflict bool
		e = tx.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM object_ref WHERE kind=? AND id=? AND head_rev=? AND deleted=0)
 OR EXISTS(SELECT 1 FROM knowledge_record r WHERE r.type_id=? AND r.state='active' AND r.id NOT IN(SELECT object FROM change_set WHERE event_id=?))
 OR EXISTS(SELECT 1 FROM object_link WHERE source_id=? OR target_id=?)`, d.kind, d.id, d.rev, d.id, d.event, d.id, d.id).Scan(&conflict)
		if e != nil {
			return b, e
		}
		if conflict {
			b.Compensation = rand.Text()
			_, e = tx.Exec("INSERT INTO proposal_batch VALUES(?,?,'desktop',1,'draft',?,?)", b.Compensation, b.Task, b.Digest, b.ID)
			if e != nil {
				return b, e
			}
			for j, v := range changes {
				draft := BatchItem{ID: v.item, Kind: "compensation", Title: v.id, Body: v.inverse, Base: v.rev}
				raw, e := json.Marshal(draft)
				if e != nil {
					return b, e
				}
				if _, e = tx.Exec("INSERT INTO proposal_item VALUES(?,?,?,?,'pending')", b.Compensation, v.item, j, string(raw)); e != nil {
					return b, e
				}
			}
			return b, nil
		}
	}
	event, e := journal.BatchEvent(tx, b.ID, b.Rev+1, "reverted", b.Digest)
	if e != nil {
		return b, e
	}
	for _, d := range changes {
		snapshot := `{"deleted":true}`
		switch d.kind {
		case "entry":
			snapshot = d.inverse
			_, e = tx.Exec("UPDATE entry SET folder=json_extract(?,'$.folder'),alias=json_extract(?,'$.alias'),rev=rev+1 WHERE id=?", snapshot, snapshot, d.id)
		case "knowledge_type":
			if _, e = tx.Exec("DELETE FROM type_alias WHERE type_id=?", d.id); e == nil {
				_, e = tx.Exec("UPDATE knowledge_type SET state='deleted',rev=rev+1 WHERE id=?", d.id)
			}
		case "knowledge_record":
			if _, e = tx.Exec("DELETE FROM record_fts WHERE id=?", d.id); e != nil {
				return b, e
			}
			if _, e = tx.Exec("DELETE FROM index_job WHERE object=?", d.id); e != nil {
				return b, e
			}
			_, e = tx.Exec("UPDATE knowledge_record SET state='deleted',rev=rev+1 WHERE id=?", d.id)
		default:
			return b, ErrConflict
		}
		if e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO object_version VALUES(?,?,?,?,?,'desktop',unixepoch(),?,?)", d.kind, d.id, d.rev+1, b.ID, d.item, snapshot, sum([]byte(snapshot))); e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO change_set VALUES(?,?,?,?,?,?,(SELECT snapshot FROM object_version WHERE kind=? AND object=? AND rev=?),?)", event, d.item, d.kind, d.id, d.rev, d.rev+1, d.kind, d.id, d.rev, d.event); e != nil {
			return b, e
		}
		if e = journal.BatchTrace(tx, event, d.kind, d.id, "reverted"); e != nil {
			return b, e
		}
	}
	if _, e = tx.Exec("UPDATE proposal_batch SET rev=rev+1,state='reverted' WHERE id=?", b.ID); e != nil {
		return b, e
	}
	return loadBatch(tx, b.ID)
}
