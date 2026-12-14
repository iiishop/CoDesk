package workspace

import "strings"

// Local-only projections. The gate reference must resolve before a candidate
// participates in ranking. Additional anchors are checked in the same snapshot.
// Never use a raw event, assignment snapshot or external execution as text.
type chatProjection struct{ kind, gate, query string }

var chatProjections = func() []chatProjection {
	p := []chatProjection{
		{"entity", "entity", identityIndex + ` SELECT p.id,p.revision,'',p.title,p.body||char(10)||coalesce((SELECT group_concat(value,char(10)) FROM identities WHERE id=p.id AND part<>'name'),''),0,e.kind FROM search_projection p JOIN entity e ON p.id=e.id WHERE p.kind='entity'`},
		{"exchange", "exchange", `SELECT id,revision,'',title,body,unixepoch(occurred_at),'recorded' FROM exchange WHERE deleted=0`},
		{"commitment", "commitment", `SELECT c.id,c.revision,'',a.name||' → '||b.name,c.body,unixepoch(c.due_at),c.status FROM commitment c JOIN entity a ON c.promisor_id=a.id JOIN entity b ON c.promisee_id=b.id WHERE c.deleted=0`},
		{"claim", "claim", `SELECT id,revision,'',predicate,value,unixepoch(recorded_at),coalesce(nullif(changed_status,''),status) FROM claim WHERE deleted=0`},
		{"conversation_message", "conversation_message", `SELECT id,1,'','原话',body,unixepoch(recorded_at),'recorded' FROM conversation_message`},
		{"relation", "relation", `SELECT id,revision,'',source_name||' · '||target_name,forward||char(10)||reverse,unixepoch(changed_at),action FROM active_organization_relation`},
		{"document", "document", `SELECT d.id,d.revision,'',v.title,v.markdown,unixepoch(v.recorded_at),'current' FROM document d JOIN document_revision v ON d.id=v.document_id AND d.revision=v.revision WHERE d.deleted=0`},
		{"attachment", "attachment", `SELECT d.id,d.revision,r.hash,r.source,v.markdown,unixepoch(v.recorded_at),r.state FROM revision r JOIN document d ON d.id=r.doc AND d.revision=r.rev JOIN blob b ON b.hash=r.hash AND b.state='ready' JOIN document_revision v ON v.document_id=d.id AND v.revision=d.revision WHERE d.deleted=0`},
		{"work_item", "work_item", `SELECT id,revision,'',title,goal||char(10)||acceptance,unixepoch(updated_at),status FROM work_item WHERE deleted=0`},
		{"work_progress", "work_item", `SELECT w.id,w.revision,cast(a.revision AS TEXT),w.title,coalesce(a.delta->>'$.kind','')||' '||m.body,unixepoch(a.at),CASE WHEN a.reverted THEN 'reverted' ELSE 'applied' END,'conversation_message',m.id,1 FROM assignment_event a JOIN work_item w ON w.id=a.work JOIN assignment_source s ON s.batch=a.batch JOIN conversation_message m ON m.id=s.source WHERE w.deleted=0`},
		{"reminder", "work_item", `SELECT f.work,f.revision,f.condition||'/'||f.part,w.title,'提醒 '||f.condition||' '||f.deadline,unixepoch(f.deadline),f.condition FROM reminder_facts f JOIN work_item w ON w.id=f.work`},
		{"dependency", "work_item", `SELECT a.id,a.revision,b.id,a.title,b.title,unixepoch(a.updated_at),a.status,'work_item',b.id,b.revision FROM blocked_by l JOIN work_item a ON l.item=a.id JOIN work_item b ON l.blocker=b.id WHERE a.deleted=0 AND b.deleted=0`},
		{"project_link", "work_item", `WITH links(project,pr,work,wr,role) AS (
 SELECT source_id,source_revision,target_id,target_revision,role FROM object_link WHERE source_kind='entity' AND target_kind='work_item'
 UNION SELECT target_id,target_revision,source_id,source_revision,role FROM object_link WHERE target_kind='entity' AND source_kind='work_item')
 SELECT w.id,w.revision,p.id,p.name,w.title,unixepoch(w.updated_at),l.role,'entity',p.id,p.revision FROM links l JOIN entity p ON p.id=l.project AND p.revision=l.pr JOIN work_item w ON w.id=l.work AND w.revision=l.wr WHERE p.kind='project' AND p.deleted=0 AND p.redirect_to IS NULL AND w.deleted=0`},
		{"canvas_element", "canvas_element", `SELECT c.id,c.revision,e.id,c.title,e.body->>'$.label',0,e.body->>'$.kind' FROM canvas c JOIN canvas_element e ON c.id=e.canvas_id WHERE coalesce(e.body->>'$.hidden',0)=0 AND coalesce(e.body->>'$.stale',0)=0`},
		{"knowledge_record", "knowledge_record", `SELECT id,rev,'',title,body_md,0,state FROM knowledge_record WHERE state='active'`},
		{"knowledge_field", "knowledge_field", `SELECT r.id,r.rev,f.key,r.title||' · '||f.key,f.value,0,f.layer FROM field_value f JOIN knowledge_record r ON r.id=f.record_id AND r.rev=f.rev WHERE r.state='active'`},
		{"workbench", "", `SELECT id,rev,'','工作台 · 待审批',CASE state WHEN 'draft' THEN '草稿' WHEN 'pending' THEN '待确认' ELSE '有冲突' END||' · '||(SELECT count(*) FROM proposal_item WHERE batch=b.id)||' 项',0,state FROM proposal_batch b WHERE state IN ('pending','draft','conflicted')`},
		{"chat", "", `SELECT id,1,'','原话',body,created,'user',session FROM agent_chat_message WHERE sender='user'`},
		{"evidence", "", `WITH sources(kind,id,revision,title,body) AS (
 SELECT 'exchange',id,revision,title,body FROM exchange WHERE deleted=0
 UNION ALL SELECT 'conversation_message',id,1,'原话',body FROM conversation_message
 UNION ALL SELECT 'document',d.id,d.revision,v.title,v.markdown FROM document d JOIN document_revision v ON d.id=v.document_id AND d.revision=v.revision WHERE d.deleted=0)
 SELECT e.id,1,'',s.title,cast(substr(cast(s.body AS blob),e.start_byte+1,e.end_byte-e.start_byte) AS TEXT),unixepoch(e.recorded_at),'quote',s.kind,s.id,s.revision FROM evidence e JOIN sources s ON e.source_kind=s.kind AND e.source_id=s.id AND e.source_revision=s.revision WHERE e.end_byte<=length(cast(s.body AS blob))`},
	}
	for _, spec := range resourceSpecs {
		skip := spec.kind == "summary"
		for _, v := range p {
			if v.kind == spec.kind {
				skip = true
			}
		}
		if skip {
			continue
		}
		meta := "0,'current'"
		join := ""
		if strings.HasPrefix(spec.kind, "work_") {
			meta = "unixepoch(w.updated_at),w.status"
			join = " JOIN work_item w ON w.id=i.id"
			if spec.kind == "work_wait" {
				meta = "unixepoch(i.body->>'$.expected'),i.body->>'$.status'"
			}
		}
		p = append(p, chatProjection{spec.kind, spec.kind, "WITH items(id,rev,part,label,body) AS (" + spec.query + ") SELECT i.id,i.rev,i.part,i.label,i.body," + meta + " FROM items i" + join})
	}
	return p
}()
