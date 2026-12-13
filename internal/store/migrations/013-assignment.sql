CREATE TABLE assignment_source (
 source TEXT PRIMARY KEY REFERENCES conversation_message(id),
 session TEXT NOT NULL, message TEXT NOT NULL, task TEXT UNIQUE NOT NULL, zone TEXT NOT NULL,
 intent TEXT NOT NULL, batch TEXT UNIQUE REFERENCES proposal_batch(id), UNIQUE(session,message)
);
-- Only selected rows enter this projection. Immutable data stays in the reviewed payload.
CREATE TABLE assignment_line (
 batch TEXT, row_id TEXT, work TEXT NOT NULL REFERENCES work_item(id),
 parent TEXT REFERENCES work_item(id), checked INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(batch,row_id), FOREIGN KEY(batch,row_id) REFERENCES proposal_item(batch,id)
);
CREATE INDEX assignment_work ON assignment_line(work);
CREATE VIEW assignment_live AS
 SELECT l.*,w.revision,w.title,a.source,p.ordinal,json_extract(p.payload,'$.assignment') AS data
 FROM assignment_line l JOIN work_item w ON w.id=l.work JOIN assignment_source a ON a.batch=l.batch
 JOIN proposal_item p ON p.batch=l.batch AND p.id=l.row_id WHERE w.deleted=0;

CREATE TRIGGER assignment_parent BEFORE UPDATE OF deleted ON work_item
 WHEN NEW.deleted AND EXISTS(SELECT 1 FROM assignment_live WHERE parent=NEW.id AND work<>NEW.id)
 BEGIN SELECT RAISE(ABORT,'assignment has children'); END;
CREATE TRIGGER assignment_member BEFORE UPDATE OF deleted,redirect_to ON entity
 WHEN (NEW.deleted OR NEW.redirect_to IS NOT NULL) AND EXISTS(
 SELECT 1 FROM assignment_live l,json_each(l.data,'$.roles') r WHERE r.value->>'$.entity.id'=NEW.id
 UNION ALL SELECT 1 FROM assignment_live l,json_each(l.data,'$.waits') w WHERE w.value->>'$.person.entity.id'=NEW.id)
 BEGIN SELECT RAISE(ABORT,'assignment participant in use'); END;
CREATE TRIGGER assignment_promise BEFORE UPDATE OF deleted ON commitment
 WHEN NEW.deleted AND EXISTS(SELECT 1 FROM assignment_live l,json_each(l.data,'$.waits') w
 WHERE w.value->>'$.link' AND w.value->>'$.promise.id'=NEW.id)
 BEGIN SELECT RAISE(ABORT,'assignment commitment in use'); END;
