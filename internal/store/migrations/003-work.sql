CREATE TABLE work_item (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL,
 acceptance TEXT NOT NULL, owner_id TEXT REFERENCES entity(id),
 status TEXT NOT NULL CHECK(status IN ('backlog','todo','in_progress','in_review','blocked','done','cancelled')),
 priority TEXT NOT NULL CHECK(priority IN ('none','low','medium','high','urgent')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE blocked_by (
 item TEXT REFERENCES work_item(id), blocker TEXT REFERENCES work_item(id),
 PRIMARY KEY(item,blocker), CHECK(item<>blocker)
);
CREATE INDEX blocked_reverse ON blocked_by(blocker);
CREATE TRIGGER owner_in_use BEFORE UPDATE OF deleted ON entity
 WHEN NEW.deleted AND EXISTS(SELECT 1 FROM work_item WHERE owner_id=NEW.id AND deleted=0)
 BEGIN SELECT RAISE(ABORT,'work item owner in use'); END;
CREATE TABLE external_execution (
 item TEXT PRIMARY KEY REFERENCES work_item(id), operation_id TEXT UNIQUE NOT NULL,
 external_provider TEXT NOT NULL DEFAULT 'multica' CHECK(external_provider='multica'),
 request TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('pending','submission_unknown','linked')),
 external_issue_id TEXT UNIQUE, identifier TEXT NOT NULL DEFAULT '',
 snapshot TEXT NOT NULL DEFAULT '{}', last_sync TEXT NOT NULL DEFAULT '', sync_error TEXT NOT NULL DEFAULT ''
);
CREATE TRIGGER remove_work BEFORE UPDATE OF deleted ON work_item WHEN NEW.deleted BEGIN
 SELECT RAISE(ABORT,'submission_unknown') WHERE EXISTS(SELECT 1 FROM external_execution WHERE item=NEW.id AND phase='submission_unknown');
 DELETE FROM external_execution WHERE item=NEW.id;
 DELETE FROM blocked_by WHERE item=NEW.id OR blocker=NEW.id;
END;

DROP VIEW search_projection;
CREATE VIEW search_projection AS
  SELECT 'entity' AS kind, id, revision, name AS title,
    '' AS body FROM entity WHERE deleted=0 AND redirect_to IS NULL
  UNION ALL SELECT 'exchange', id, revision, title, body FROM exchange WHERE deleted=0
  UNION ALL SELECT 'document', d.id, d.revision, r.title, r.markdown FROM document d JOIN document_revision r
    ON r.document_id=d.id AND r.revision=d.revision WHERE d.deleted=0
  UNION ALL SELECT 'commitment', id, revision, body, '' FROM commitment WHERE deleted=0 AND status<>'cancelled'
  UNION ALL SELECT 'work_item',id,revision,title,goal||char(10)||acceptance FROM work_item WHERE deleted=0 AND status<>'cancelled';
