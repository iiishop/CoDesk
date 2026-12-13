INSERT INTO trigger_rule(id,enabled) VALUES('reminder',0),('brief',0);
CREATE TABLE reminder_rules(
 version INTEGER PRIMARY KEY, config TEXT NOT NULL CHECK(json_valid(config))
);
INSERT INTO reminder_rules VALUES(1,'{"version":1,"enabled":false,"brief":true,"briefTime":"08:30","time":"09:30","leadDays":2,"repeat":"once","scope":"all","conditions":["near","waiting","blocked","report","decision"]}');

-- A private record contains references, never a cached title or source text.
CREATE TABLE personal_brief(
 day TEXT PRIMARY KEY, event_id TEXT UNIQUE NOT NULL REFERENCES local_event,
 refs TEXT NOT NULL CHECK(json_valid(refs))
);

CREATE VIEW reminder_facts AS
 WITH active AS (
 SELECT l.work,l.revision,l.data,w.status,a.message,l.row_id,
 EXISTS(SELECT 1 FROM json_each(l.data,'$.roles') WHERE value->>'$.role'='owner' AND value->>'$.name'='我') mine,
 EXISTS(SELECT 1 FROM json_each(l.data,'$.roles') WHERE value->>'$.role'='assignor' AND value->>'$.name'<>'我') assigned
 FROM assignment_live l JOIN work_item w ON w.id=l.work JOIN assignment_source a ON a.batch=l.batch
 WHERE l.data->>'$.kind'<>'check' AND w.status<>'cancelled'
 ), changes AS (
 SELECT e.work,e.delta->>'$.kind' kind,a.message,e.revision FROM assignment_event e
 JOIN proposal_batch p ON p.id=e.batch JOIN assignment_source a ON a.batch=e.batch
 WHERE p.state='applied' AND e.reverted=0
 ), origins AS (
 -- Like verifyManualWait, bind a wait to its still-applied creation revision.
 SELECT v.object work,j.key idx,v.rev,a.message FROM object_version v
 JOIN assignment_source a ON a.batch=v.batch JOIN proposal_batch p ON p.id=v.batch,
 json_each(v.snapshot,'$.waits') j
 WHERE v.kind='work_item' AND v.rev=1 AND p.state='applied' AND j.key IS NOT NULL
 UNION ALL
 SELECT c.work,json_array_length(v.snapshot,'$.row.waits')-1,c.revision,c.message
 FROM changes c JOIN object_version v ON v.kind='work_item' AND v.object=c.work AND v.rev=c.revision
 WHERE c.kind IN ('wait','partial')
 ), waits AS (
 SELECT work,idx,min(rev) rev,message FROM origins GROUP BY work,idx HAVING count(*)=1
 ), facts(work,condition,part,deadline,identity) AS (
 SELECT work,'near','due',data->>'$.due',data->>'$.due' FROM active WHERE status<>'done' AND data->>'$.due'<>''
 UNION ALL
 SELECT a.work,'waiting',cast(j.key AS TEXT),j.value->>'$.expected',json_array(o.rev,j.value)
 FROM active a,json_each(data,'$.waits') j JOIN waits o ON o.work=a.work AND o.idx=j.key
 WHERE status<>'done' AND j.value->>'$.status'='waiting' AND j.value->>'$.expected'<>''
 UNION ALL
 SELECT work,'blocked',b.id,'',b.id FROM active JOIN blocked_by d ON d.item=work JOIN work_item b ON b.id=d.blocker
 WHERE active.status<>'done' AND b.deleted=0 AND b.status NOT IN ('done','cancelled')
 UNION ALL
 SELECT work,'report',cast(j.key AS TEXT),'',json_array(status='done',j.value) FROM active,json_each(data,'$.roles') j
 WHERE j.value->>'$.role'='reporter' AND j.value->>'$.name'<>''
 AND NOT EXISTS(SELECT 1 FROM changes c WHERE c.work=active.work AND c.kind='reported')
 UNION ALL
 SELECT work,'decision',row_id,'',(SELECT max(revision) FROM changes c WHERE c.work=active.work AND c.kind='decision')
 FROM active WHERE status<>'done' AND EXISTS(SELECT 1 FROM changes c WHERE c.work=active.work AND c.kind='decision')
 )
 SELECT a.work,a.revision,f.condition,f.part,f.deadline,f.identity,a.mine,a.assigned,
 coalesce((SELECT message FROM waits o WHERE f.condition='waiting' AND o.work=a.work AND cast(o.idx AS TEXT)=f.part),
 (SELECT message FROM changes c WHERE c.work=a.work AND c.kind=CASE f.condition WHEN 'near' THEN 'due' ELSE f.condition END
 ORDER BY revision DESC LIMIT 1),a.message) evidence
 FROM facts f JOIN active a ON f.work=a.work;
