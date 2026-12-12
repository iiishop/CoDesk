-- One immutable revision per change. Never rewrite historical endpoint names
-- or IDs when an organization is renamed, merged or later retired.
CREATE TABLE organization_relation_revision (
 id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 source_id TEXT NOT NULL REFERENCES entity(id), source_revision INTEGER NOT NULL, source_name TEXT NOT NULL,
 target_id TEXT NOT NULL REFERENCES entity(id), target_revision INTEGER NOT NULL, target_name TEXT NOT NULL,
 forward TEXT NOT NULL, reverse TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('created','edited','ended','redirected','merged_self','merged_duplicate')),
 changed_at TEXT NOT NULL,
 PRIMARY KEY(id,revision), CHECK(source_id<>target_id)
);
CREATE INDEX organization_relation_source ON organization_relation_revision(source_id);
CREATE INDEX organization_relation_target ON organization_relation_revision(target_id);
CREATE VIEW active_organization_relation AS
 SELECT r.rowid AS seq,r.id,r.revision,r.source_id,s.revision AS source_revision,s.name AS source_name,
   r.target_id,t.revision AS target_revision,t.name AS target_name,r.forward,r.reverse,r.action,r.changed_at
 FROM organization_relation_revision r JOIN entity s ON s.id=r.source_id JOIN entity t ON t.id=r.target_id
 WHERE r.action IN ('created','edited','redirected') AND NOT EXISTS (
   SELECT 1 FROM organization_relation_revision later WHERE later.id=r.id AND later.revision>r.revision
 );
