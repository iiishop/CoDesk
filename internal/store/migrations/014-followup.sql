-- Preserve the original approved payload. Only the live assignment line
-- changes, and each application or reversal has its own source and revision.
ALTER TABLE assignment_line ADD COLUMN current_data TEXT CHECK(json_valid(current_data) OR current_data IS NULL);
DROP VIEW assignment_live;
CREATE VIEW assignment_live AS
 SELECT l.*,w.revision,w.title,a.source,p.ordinal,coalesce(l.current_data,json_extract(p.payload,'$.assignment')) AS data
 FROM assignment_line l JOIN work_item w ON w.id=l.work JOIN assignment_source a ON a.batch=l.batch
 JOIN proposal_item p ON p.batch=l.batch AND p.id=l.row_id WHERE w.deleted=0;
CREATE TABLE assignment_event(
 work TEXT NOT NULL REFERENCES work_item, revision INTEGER NOT NULL,
 batch TEXT NOT NULL REFERENCES assignment_source(batch), at TEXT NOT NULL,
 delta TEXT NOT NULL CHECK(json_valid(delta)), reverted INTEGER NOT NULL,
 PRIMARY KEY(work,revision), UNIQUE(batch,work,reverted)
);
CREATE TABLE assignment_permission(
 batch TEXT PRIMARY KEY REFERENCES assignment_source(batch),
 version TEXT NOT NULL, channel TEXT NOT NULL
);
