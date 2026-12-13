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
		if !validOptions(f) || !logical(f.Key) || seen[f.Key] {
			return ErrConflict
		}
		seen[f.Key] = true
		switch f.Kind {
		case "text", "number", "date", "boolean", "enum", "object":
		default:
			return ErrConflict
		}
		opts, e := json.Marshal(f.Options)
		if e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO field_def VALUES(?,1,?,?,?,?)", id, f.Key, f.Kind, f.Required, string(opts)); e != nil {
			return e
		}
	}
	return nil
}

// All record writes append field and evidence versions. Only the current
// projection and its derived search/index rows are replaced.
func writeRecord(tx *sql.Tx, id string, i BatchItem, base int64, restoring bool) error {
	rev := base + 1
	fields, e := typeFields(tx, i.Type)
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
	if base == 0 {
		if _, e = tx.Exec("INSERT INTO knowledge_record VALUES(?,?,1,?,?,?,1,'active')", id, i.Type, i.Title, i.Body, string(attrs)); e != nil {
			return e
		}
	} else {
		r, e := tx.Exec("UPDATE knowledge_record SET title=?,body_md=?,attrs=?,rev=rev+1 WHERE id=? AND type_id=? AND rev=? AND state='active'", i.Title, i.Body, string(attrs), id, i.Type, base)
		if e != nil {
			return e
		}
		if n, e := r.RowsAffected(); e != nil {
			return e
		} else if n != 1 {
			return ErrConflict
		}
		if _, e = tx.Exec("DELETE FROM record_fts WHERE id=?", id); e != nil {
			return e
		}
		if _, e = tx.Exec("DELETE FROM index_job WHERE object=?", id); e != nil {
			return e
		}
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
		text, e := fieldText(tx, f, v)
		if e != nil {
			return e
		}
		if v.Layer != "fact" && v.Layer != "inference" {
			return ErrConflict
		}
		if _, e = valueCitation(tx, v, restoring); e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO field_value VALUES(?,?,?,?,?)", id, rev, f.Key, text, v.Layer); e != nil {
			return e
		}
		if v.Ref != nil {
			if _, e = tx.Exec("INSERT INTO field_reference VALUES(?,?,?,?,?,?)", id, rev, f.Key, v.Ref.Kind, v.Ref.ID, v.Ref.Revision); e != nil {
				return e
			}
		}
		// Conversation evidence uses the immutable message id/hash in attrs and
		// object_version. evidence_ref has a foreign key exclusively to file chunks.
		if !strings.HasPrefix(v.Chunk, "chat:") {
			if _, e = tx.Exec("INSERT INTO evidence_ref VALUES(?,?,?,?,?,'support')", id, rev, f.Key, v.Chunk, v.Hash); e != nil {
				return e
			}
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
	_, e = tx.Exec("INSERT INTO index_job VALUES(?,?,?,'','embed')", id, rev, sum([]byte(text)))
	return e
}
func (s *Service) applyItem(tx *sql.Tx, b Batch, event string, i BatchItem, ids map[string]string, choice string) (string, error) {
	id := rand.Text()
	before := "{}"
	base := int64(0)
	var e error
	switch i.Kind {
	case "entity", "exchange", "document", "claim", "commitment":
		r, prior, err := s.applyCore(tx, b, event, i, ids, choice)
		if err != nil {
			return "", err
		}
		if prior == "" {
			return r.ID, nil
		}
		return r.ID, recordDelta(tx, b.ID, event, i.ID, r, prior, i)
	case "knowledge_type":
		e = createType(tx, id, i)
	case "knowledge_record":
		if strings.HasPrefix(i.Type, "@") {
			i.Type = ids[i.Type[1:]]
		}
		for k, v := range i.Values {
			if v.Ref != nil {
				r := resolveRef(*v.Ref, ids)
				v.Ref = &r
				i.Values[k] = v
			}
		}
		if e = checkRecord(tx, i); e != nil {
			return "", e
		}
		switch choice {
		case "keep_both":
			// Preserve the approved record and add a separately searchable inference.
			i.Title = truncate("风险推理 · "+i.Title, 255)
			i.Body = "与已有记录 " + i.Target + " 的资料不一致，需核实。" + i.Body
			for key, v := range i.Values {
				v.Layer = "inference"
				i.Values[key] = v
			}
		case "use_new":
			id, base = i.Target, i.Base
			raw, err := json.Marshal(i.Before)
			if err != nil {
				return "", err
			}
			before = string(raw)
		}
		e = writeRecord(tx, id, i, base, false)
		if e == nil && choice == "keep_both" {
			for key, v := range i.Before.Values {
				if next, ok := i.Values[key]; ok && next.Chunk != v.Chunk && !strings.HasPrefix(v.Chunk, "chat:") {
					if _, e = tx.Exec("INSERT INTO evidence_ref VALUES(?,1,?,?,?,'contradict')", id, key, v.Chunk, v.Hash); e != nil {
						return "", e
					}
				}
			}
		}
	case "object_link":
		if i.Link == nil {
			return "", ErrConflict
		}
		l := *i.Link
		l.Source = resolveRef(l.Source, ids)
		l.Target = resolveRef(l.Target, ids)
		i.Link = &l
		e = addLink(tx, id, l)
	case "entry":
		id = i.Entry
		base = i.Base
		e = tx.QueryRow("SELECT json_object('folder',folder,'alias',alias) FROM entry WHERE id=?1 AND rev=?2 AND NOT EXISTS(SELECT 1 FROM change_set WHERE event_id=?3 AND kind='entry' AND object=?1)", id, base, event).Scan(&before)
		if errors.Is(e, sql.ErrNoRows) {
			return "", ErrConflict
		}
		if e == nil {
			e = moveEntry(tx, id, i.Folder, i.Title, base)
		}
	default:
		return "", ErrConflict
	}
	if e != nil {
		return "", e
	}
	return id, recordDelta(tx, b.ID, event, i.ID, Ref{i.Kind, id, base + 1}, before, i)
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
func (s *Service) undo(tx *sql.Tx, b Batch, review *Batch) (Batch, error) {
	type delta struct {
		event, item, kind, id, inverse string
		appliedRev, rev                int64
	}
	var compensation bool
	if e := tx.QueryRow("SELECT caused_by IS NOT NULL FROM proposal_batch WHERE id=?", b.ID).Scan(&compensation); e != nil {
		return b, e
	}
	if compensation {
		return b, ErrConflict
	}
	rows, e := tx.Query(`SELECT c.event_id,c.item,c.kind,c.object,c.inverse,c.to_rev FROM change_set c JOIN local_event l ON c.event_id=l.id WHERE l.subject_type='proposal_batch' AND l.subject_id=? AND l.outcome='applied' ORDER BY c.rowid DESC`, b.ID)
	if e != nil {
		return b, e
	}
	changes, e := collect(rows, func(r *sql.Rows) (d delta, e error) {
		e = r.Scan(&d.event, &d.item, &d.kind, &d.id, &d.inverse, &d.appliedRev)
		return
	})
	if e != nil {
		return b, e
	}
	if review != nil && len(review.Items) != len(changes) {
		return b, ErrConflict
	}
	_, capture := captureSource(b)
	if (capture || b.AssignmentSource != nil) && len(changes) > 0 {
		b.BlockedBy, e = captureDependencies(tx, changes[0].event)
		if e != nil {
			return b, e
		}
		if len(b.BlockedBy) == 0 {
			b.BlockedBy = nil
		}
		if len(b.BlockedBy) > 0 && review != nil {
			return b, ErrConflict
		}
	}
	var proposed []BatchItem
	modified := false
	needsReview := false
	// An earlier inverse in this order can free a name for a later one.
	released := map[string]bool{}
	for idx := range changes {
		d := &changes[idx]
		var rev int64
		var deleted, dependency bool
		e = tx.QueryRow(`SELECT head_rev,deleted FROM object_ref WHERE kind=? AND id=?`, d.kind, d.id).Scan(&rev, &deleted)
		if e != nil {
			return b, e
		}
		e = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM knowledge_record r WHERE r.type_id=?1 AND r.state='active' AND r.id NOT IN(SELECT object FROM change_set WHERE event_id=?2))
 OR EXISTS(SELECT 1 FROM object_link WHERE (source_id=?1 OR target_id=?1) AND id NOT IN (SELECT object FROM change_set WHERE event_id=?2))
 OR EXISTS(SELECT 1 FROM field_reference f JOIN knowledge_record r ON r.id=f.record_id AND r.rev=f.rev WHERE r.state='active' AND f.target_id=?1 AND f.record_id NOT IN(SELECT object FROM change_set WHERE event_id=?2))`, d.id, d.event).Scan(&dependency)
		if e != nil {
			return b, e
		}
		// Restoring an existing profile or claim keeps its identity and links.
		if coreItem(d.kind) && d.inverse != "{}" {
			dependency = false
		}
		current := ""
		if coreItem(d.kind) && !deleted {
			current, e = s.currentCore(tx, d.kind, d.id)
			if e != nil {
				return b, e
			}
		}
		if d.kind == "work_item" && !deleted {
			current, e = assignmentSnapshot(tx, d.id)
			if e != nil {
				return b, e
			}
			var external bool
			if e = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM external_execution WHERE item=?)", d.id).Scan(&external); e != nil {
				return b, e
			}
			dependency = d.inverse == "{}" && (dependency || external)
		}
		if d.kind == "entry" {
			if e = tx.QueryRow("SELECT json_object('folder',folder,'alias',alias) FROM entry WHERE id=?", d.id).Scan(&current); e != nil {
				return b, e
			}
			var occupant string
			e = tx.QueryRow("SELECT id FROM entry WHERE folder=json_extract(?1,'$.folder') AND alias=json_extract(?1,'$.alias') AND id<>?2", d.inverse, d.id).Scan(&occupant)
			if e != nil && !errors.Is(e, sql.ErrNoRows) {
				return b, e
			}
			dependency = dependency || e == nil && !released[occupant]
			released[d.id] = true
		}
		d.rev = rev
		if review != nil {
			item := review.Items[idx]
			if deleted || dependency || item.Kind != "compensation" || item.ID != d.item || item.Title != d.id ||
				item.Base != rev || item.Current != current || item.Body != d.inverse || item.Type != d.kind {
				return b, ErrConflict
			}
			if rev != d.appliedRev {
				// Only a reviewed, complete snapshot can replace a newer manual edit.
				allowed := d.kind == "work_item" && b.AssignmentSource != nil || d.kind == "entry" || capture && matchesCaptureHead(Ref{d.kind, d.id, rev}, current)
				if rev < d.appliedRev || !allowed {
					return b, ErrConflict
				}
				// A later reviewed assignment already journaled its own head.
				// Preserve that version and only snapshot unjournaled manual edits.
				if _, e = tx.Exec(`INSERT INTO object_version SELECT ?1,?2,?3,?4,?5,'manual',unixepoch(),?6,?7
 WHERE ?1<>'work_item' OR NOT EXISTS(SELECT 1 FROM object_version WHERE kind=?1 AND object=?2 AND rev=?3 AND actor='desktop')`, d.kind, d.id, rev, review.ID, d.item, current, sum([]byte(current))); e != nil {
					return b, e
				}
			}
		} else {
			modified = modified || rev != d.appliedRev || deleted
			needsReview = needsReview || modified || dependency
			reason := ""
			if dependency {
				reason = "存在后续引用，不能自动撤销"
			}
			proposed = append(proposed, BatchItem{Reason: reason, ID: d.item, Kind: "compensation", Type: d.kind, Title: d.id, Body: d.inverse, Base: rev, Current: current})
		}
	}
	if !modified && len(b.BlockedBy) > 0 {
		return b, nil
	}
	if needsReview {
		b.Compensation = rand.Text()
		payload, e := json.Marshal(proposed)
		if e != nil {
			return b, e
		}
		if _, e = tx.Exec("INSERT INTO proposal_batch VALUES(?,?,'desktop',1,'draft',?,?)", b.Compensation, b.Task, sum(payload), b.ID); e != nil {
			return b, e
		}
		for j, item := range proposed {
			raw, e := json.Marshal(item)
			if e != nil {
				return b, e
			}
			if _, e = tx.Exec("INSERT INTO proposal_item VALUES(?,?,?,?,'pending')", b.Compensation, item.ID, j, string(raw)); e != nil {
				return b, e
			}
		}
		return b, nil
	}
	if review != nil {
		approval, e := journal.BatchEvent(tx, review.ID, review.Rev+1, "applied", review.Digest)
		if e != nil {
			return b, e
		}
		if e = journal.BatchTrace(tx, approval, "proposal_batch", b.ID, "compensated"); e != nil {
			return b, e
		}
		if _, e = tx.Exec("UPDATE proposal_item SET decision='applied' WHERE batch=?", review.ID); e != nil {
			return b, e
		}
		if _, e = tx.Exec("UPDATE proposal_batch SET rev=rev+1,state='applied' WHERE id=?", review.ID); e != nil {
			return b, e
		}
	}
	event, e := journal.BatchEvent(tx, b.ID, b.Rev+1, "reverted", b.Digest)
	if e != nil {
		return b, e
	}
	for _, d := range changes {
		snapshot := `{"deleted":true}`
		switch d.kind {
		case "work_item":
			if b.AssignmentSource == nil {
				return b, ErrConflict
			}
			if d.inverse != "{}" {
				snapshot, e = s.restoreLine(tx, b.ID, Ref{d.kind, d.id, d.rev}, d.inverse)
				break
			}
			if _, e = tx.Exec("UPDATE work_item SET deleted=1,revision=revision+1 WHERE id=?", d.id); e == nil {
				e = s.refreshIndex(tx, Ref{d.kind, d.id, d.rev + 1})
			}
		case "entity", "exchange", "document", "claim", "commitment":
			e = s.restoreCore(tx, Ref{d.kind, d.id, d.rev}, d.appliedRev, d.inverse)
			if d.inverse != "{}" {
				snapshot = d.inverse
			}
		case "object_link":
			_, e = tx.Exec("DELETE FROM object_link WHERE id=? AND rev=?", d.id, d.rev)
		case "entry":
			snapshot = d.inverse
			var dest struct{ Folder, Alias string }
			if e = json.Unmarshal([]byte(snapshot), &dest); e == nil {
				e = moveEntry(tx, d.id, dest.Folder, dest.Alias, d.rev)
			}
		case "knowledge_type":
			if _, e = tx.Exec("DELETE FROM type_alias WHERE type_id=?", d.id); e == nil {
				_, e = tx.Exec("UPDATE knowledge_type SET state='deleted',rev=rev+1 WHERE id=?", d.id)
			}
		case "knowledge_record":
			if d.inverse != "{}" {
				var old RecordSnapshot
				if e = json.Unmarshal([]byte(d.inverse), &old); e != nil {
					return b, e
				}
				if old.ID != d.id || old.Rev != d.rev-1 {
					return b, ErrConflict
				}
				item := BatchItem{ID: d.item, Kind: d.kind, Type: old.Type, Title: old.Title, Body: old.Body, Values: old.Values}
				if e = writeRecord(tx, d.id, item, d.rev, true); e != nil {
					return b, e
				}
				// Scalar attrs contain the supporting quote only. Restore all
				// additional stances from the immutable prior field version as well.
				if _, e = tx.Exec(`INSERT INTO evidence_ref(owner,owner_rev,field,chunk_id,quote_hash,stance)
 SELECT owner,?,field,chunk_id,quote_hash,stance FROM evidence_ref
 WHERE owner=? AND owner_rev=? AND stance<>'support'`, d.rev+1, d.id, old.Rev); e != nil {
					return b, e
				}
				raw, err := json.Marshal(item)
				if err != nil {
					return b, err
				}
				snapshot = string(raw)
				break
			}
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
	if review != nil {
		return loadBatch(tx, review.ID)
	}
	return loadBatch(tx, b.ID)
}

func typeFields(tx *sql.Tx, id string) ([]Field, error) {
	rows, e := tx.Query("SELECT f.key,f.kind,f.required,f.enum_values FROM field_def f JOIN knowledge_type t ON t.id=f.type_id WHERE t.state='active' AND t.id=? AND f.v=1", id)
	if e != nil {
		return nil, e
	}
	fields, e := collect(rows, func(r *sql.Rows) (f Field, e error) {
		var raw string
		e = r.Scan(&f.Key, &f.Kind, &f.Required, &raw)
		if e == nil {
			e = json.Unmarshal([]byte(raw), &f.Options)
		}
		return
	})
	if e != nil {
		return nil, e
	}
	return fields, nil
}
