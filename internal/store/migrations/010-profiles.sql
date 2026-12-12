-- Rebuild the kind constraint without renaming the referenced table.
-- Restore every original key before the transaction checks child references.
PRAGMA defer_foreign_keys=ON;
DROP VIEW search_projection;
CREATE TEMP TABLE prior_entity AS SELECT * FROM entity;
DROP TABLE entity;
CREATE TABLE entity (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('person','organization','team','project','topic')),
  name TEXT NOT NULL, redirect_to TEXT REFERENCES entity(id), deleted INTEGER NOT NULL DEFAULT 0,
  bio TEXT NOT NULL DEFAULT '', organization_id TEXT REFERENCES entity(id),
  CHECK(id <> redirect_to), CHECK(organization_id IS NULL OR kind='team')
);
INSERT INTO entity(id,revision,kind,name,redirect_to,deleted)
 SELECT id,revision,kind,name,redirect_to,deleted FROM prior_entity;
DROP TABLE prior_entity;
CREATE INDEX entity_redirect ON entity(redirect_to);
CREATE INDEX entity_lookup ON entity(kind,organization_id,name COLLATE NOCASE) WHERE deleted=0 AND redirect_to IS NULL;
CREATE TRIGGER owner_in_use BEFORE UPDATE OF deleted ON entity
 WHEN NEW.deleted AND EXISTS(SELECT 1 FROM work_item WHERE owner_id=NEW.id AND deleted=0)
 BEGIN SELECT RAISE(ABORT,'work item owner in use'); END;
CREATE TRIGGER ref_entity_INSERT AFTER INSERT ON entity BEGIN
 INSERT INTO object_ref VALUES('entity',NEW.id,NEW.revision,NEW.deleted);
END;
CREATE TRIGGER ref_entity_UPDATE AFTER UPDATE ON entity BEGIN
 UPDATE object_ref SET head_rev=NEW.revision,deleted=NEW.deleted WHERE kind='entity' AND id=NEW.id;
END;

-- Preserve different sources and validity windows for the same spelling.
ALTER TABLE entity_alias RENAME TO prior_alias;
CREATE TABLE entity_alias (
  entity_id TEXT NOT NULL REFERENCES entity(id), alias TEXT NOT NULL, folded TEXT NOT NULL,
  scope TEXT NOT NULL, source TEXT NOT NULL, valid_from TEXT NOT NULL, valid_to TEXT NOT NULL,
  PRIMARY KEY(entity_id, folded, scope, source, valid_from, valid_to)
);
INSERT INTO entity_alias SELECT * FROM prior_alias;
DROP TABLE prior_alias;
CREATE INDEX entity_alias_prefix ON entity_alias(folded);
CREATE TABLE entity_tag (
 entity_id TEXT NOT NULL REFERENCES entity(id), tag TEXT NOT NULL,
 PRIMARY KEY(entity_id,tag COLLATE NOCASE)
);
CREATE TABLE entity_contact (
 entity_id TEXT NOT NULL REFERENCES entity(id), kind TEXT NOT NULL, value TEXT NOT NULL,
 label TEXT NOT NULL, is_primary INTEGER NOT NULL,
 PRIMARY KEY(entity_id,kind,value,label,is_primary)
);
CREATE TABLE entity_attribute (
 entity_id TEXT NOT NULL REFERENCES entity(id), key TEXT NOT NULL, value TEXT NOT NULL, note TEXT NOT NULL,
 PRIMARY KEY(entity_id,key,value,note)
);
CREATE TABLE entity_affiliation (
 entity_id TEXT NOT NULL REFERENCES entity(id), organization_id TEXT NOT NULL REFERENCES entity(id),
 department_id TEXT REFERENCES entity(id), title TEXT NOT NULL, is_current INTEGER NOT NULL,
 valid_from TEXT NOT NULL, valid_to TEXT NOT NULL, note TEXT NOT NULL
);
CREATE INDEX affiliation_person ON entity_affiliation(entity_id);
CREATE INDEX affiliation_org ON entity_affiliation(organization_id);
CREATE INDEX affiliation_team ON entity_affiliation(department_id);

CREATE VIEW search_projection AS
 SELECT 'entity' AS kind,e.id,e.revision,e.name AS title,
   e.bio||char(10)||coalesce(parent.name,'')||char(10)||
   coalesce((SELECT group_concat(tag,char(10)) FROM entity_tag WHERE entity_id=e.id),'')||char(10)||
   coalesce((SELECT group_concat(value||char(10)||label,char(10)) FROM entity_contact WHERE entity_id=e.id),'')||char(10)||
   coalesce((SELECT group_concat(key||char(10)||value||char(10)||note,char(10)) FROM entity_attribute WHERE entity_id=e.id),'')||char(10)||
   coalesce((SELECT group_concat(o.name||char(10)||coalesce(d.name,'')||char(10)||a.title||char(10)||a.note,char(10))
     FROM entity_affiliation a JOIN entity o ON a.organization_id=o.id LEFT JOIN entity d ON a.department_id=d.id
     WHERE a.entity_id=e.id),'') AS body
 FROM entity e LEFT JOIN entity parent ON e.organization_id=parent.id
 WHERE e.deleted=0 AND e.redirect_to IS NULL
  UNION ALL SELECT 'exchange', id, revision, title, body FROM exchange WHERE deleted=0
  UNION ALL SELECT 'document', d.id, d.revision, r.title, r.markdown FROM document d JOIN document_revision r
    ON r.document_id=d.id AND r.revision=d.revision WHERE d.deleted=0
  UNION ALL SELECT 'commitment', id, revision, body, '' FROM commitment WHERE deleted=0 AND status<>'cancelled'
  UNION ALL SELECT 'work_item',id,revision,title,goal||char(10)||acceptance FROM work_item WHERE deleted=0 AND status<>'cancelled';
