package workspace

import (
	"context"
	"database/sql"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
)

// Project only a single reviewed value. Names, matching candidates, source
// excerpts and relationship endpoints are never loaded as a composite row.
var assignmentSpecs = []resourceSpec{
	{"work_due", "work_item", `SELECT work,revision,'due',title||' · 截止',data->>'$.due' FROM assignment_live WHERE data->>'$.due'<>''`},
	{"work_deliverable", "work_item", `SELECT work,revision,'deliverable',title||' · 交付物',data->>'$.deliverable' FROM assignment_live WHERE data->>'$.deliverable'<>''`},
	{"work_evidence", "work_item", `SELECT work,revision,row_id,title||' · 证据 · '||ordinal,data->>'$.quote' FROM assignment_live`},
	{"work_check", "work_item", `SELECT work,revision,row_id,title||' · 清单 · '||ordinal,json_object('title',data->>'$.title','checked',checked) FROM assignment_live WHERE data->>'$.kind'='check'`},
	{"work_role", "work_item", `SELECT work,revision,cast(j.key AS TEXT),title||' · '||(j.value->>'$.role')||' · '||j.key,
 json_object('role',j.value->>'$.role','name',j.value->>'$.name') FROM assignment_live,json_each(data,'$.roles') j WHERE j.key IS NOT NULL`},
	{"work_wait", "work_item", `SELECT work,revision,cast(j.key AS TEXT),title||' · 等回复 · '||j.key,
 json_object('name',j.value->>'$.person.name','body',j.value->>'$.body','expected',j.value->>'$.expected','status',j.value->>'$.status')
 FROM assignment_live,json_each(data,'$.waits') j WHERE j.key IS NOT NULL`},
	{"work_parent", "work_item", `SELECT l.work,l.revision,p.id,l.title||' · 上级',p.title FROM assignment_live l JOIN work_item p ON p.id=l.parent WHERE p.deleted=0 AND l.work<>p.id`},
	{"work_dependency", "work_item", `SELECT l.work,l.revision,p.id,l.title||' · 前置 · '||p.title,p.title FROM assignment_live l JOIN blocked_by d ON d.item=l.work JOIN work_item p ON p.id=d.blocker WHERE p.deleted=0 AND l.data->>'$.kind'<>'check'`},
}

// Resolve sources under the same snapshot used by preview, model and export.
// The original message constrains even ordinary work_field reads. Child work
// also inherits its parent's policy, independently of the blocker graph.
func assignmentSources(ctx context.Context, tx *sql.Tx, r access.Ref) ([]access.Ref, error) {
	var query string
	args := []any{r.ID, r.Part}
	switch r.Kind {
	case "work_item":
		query = `SELECT 'conversation_message',source,1,'' FROM assignment_live WHERE work=?1 AND data->>'$.kind'<>'check'
 UNION SELECT 'conversation_message',a.source,1,'' FROM assignment_event e JOIN assignment_source a ON e.batch=a.batch WHERE e.work=?1
 UNION ALL SELECT 'work_item',w.id,w.revision,'' FROM assignment_live l JOIN work_item w ON w.id=l.parent WHERE l.work=?1 AND w.id<>l.work`
		args = args[:1]
	case "work_parent", "work_dependency":
		query = `SELECT 'work_field',id,revision,'title' FROM work_item WHERE id=?2 AND deleted=0`
	case "work_role":
		query = `SELECT 'field',v.value->>'$.entity.id',v.value->>'$.entity.revision','name' FROM assignment_live,json_each(data,'$.roles') v
 WHERE work=?1 AND cast(v.key AS TEXT)=?2 AND v.value->>'$.entity.id' IS NOT NULL`
	case "work_wait":
		query = `WITH waits AS (SELECT v.value AS x FROM assignment_live,json_each(data,'$.waits') v WHERE work=?1 AND cast(v.key AS TEXT)=?2)
 SELECT 'field',x->>'$.person.entity.id',x->>'$.person.entity.revision','name' FROM waits WHERE x->>'$.person.entity.id' IS NOT NULL
 UNION ALL SELECT 'commitment',x->>'$.promise.id',x->>'$.promise.revision','' FROM waits WHERE x->>'$.link'`
	}
	rows, e := tx.QueryContext(ctx, query, args...)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(row *sql.Rows) (ref access.Ref, e error) {
		e = row.Scan(&ref.Kind, &ref.ID, &ref.Revision, &ref.Part)
		return
	})
}

// ReminderAccess exposes only the owner's read decision. The event worker has
// neither model capabilities nor an authority to grant or change access.
func ReminderAccess(db *store.DB) func(*sql.Tx, string, int64, string, string) (string, error) {
	gate := access.New(db, adapters()).Decisions()
	return func(tx *sql.Tx, id string, rev int64, kind, part string) (string, error) {
		return gate.AuthorizeTx(context.Background(), tx, access.Request{Action: access.Read}, []access.Ref{
			{Kind: "work_field", ID: id, Revision: rev, Part: "title"},
			{Kind: kind, ID: id, Revision: rev, Part: part},
		})
	}
}
