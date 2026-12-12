-- SQLite cannot drop the v3 single-provider CHECK or global issue UNIQUE in place.
DROP TRIGGER IF EXISTS remove_work;
ALTER TABLE external_execution RENAME TO execution_v3;
CREATE TABLE external_execution (
 item TEXT PRIMARY KEY REFERENCES work_item(id), operation_id TEXT UNIQUE NOT NULL,
 external_provider TEXT NOT NULL CHECK(external_provider NOT IN ('','local')),
 request TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('pending','submission_unknown','linked')),
 external_issue_id TEXT, identifier TEXT NOT NULL DEFAULT '',
 snapshot TEXT NOT NULL DEFAULT '{}', last_sync TEXT NOT NULL DEFAULT '', sync_error TEXT NOT NULL DEFAULT '',
 cursor_id TEXT NOT NULL DEFAULT '', UNIQUE(external_provider,external_issue_id)
);
INSERT INTO external_execution(item,operation_id,external_provider,request,phase,external_issue_id,identifier,snapshot,last_sync,sync_error)
 SELECT item,operation_id,external_provider,request,phase,external_issue_id,identifier,snapshot,last_sync,sync_error FROM execution_v3;
DROP TABLE execution_v3;

CREATE TABLE IF NOT EXISTS event_work(source_key TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES work_item(id));
CREATE INDEX IF NOT EXISTS event_work_item ON event_work(item);
CREATE INDEX IF NOT EXISTS schedule_object ON schedule(subject_type,subject_id,revision);

-- Only business state and sorted blocker identities participate in change detection.
CREATE VIEW IF NOT EXISTS work_slots AS
 SELECT json_array('work_item',w.id,w.revision) source_key,'change' rule_id,'work_item' subject_type,
 w.id subject_id,w.revision revision,json_object('status',w.status,'blockedBy',
 (SELECT json_group_array(blocker ORDER BY blocker) FROM blocked_by WHERE item=w.id)) snapshot,
 cast(w.revision AS TEXT) slot,unixepoch() next_fire_at
 FROM work_item w WHERE deleted=0;

CREATE TRIGGER remove_work AFTER UPDATE OF deleted ON work_item WHEN NEW.deleted BEGIN
 SELECT RAISE(ABORT,'submission_unknown') WHERE EXISTS(SELECT 1 FROM external_execution WHERE item=NEW.id AND phase='submission_unknown');
 UPDATE event_cursor SET authorized=0,state='',seq=seq+1 WHERE subject_id=(SELECT cursor_id FROM external_execution WHERE item=NEW.id);
 DELETE FROM external_execution WHERE item=NEW.id;
 DELETE FROM blocked_by WHERE item=NEW.id OR blocker=NEW.id;
END;

-- Workspace.DeleteObject also changes the surviving dependent's blocker set.
CREATE TRIGGER IF NOT EXISTS removed_blocker AFTER DELETE ON blocked_by
 WHEN EXISTS(SELECT 1 FROM work_item WHERE id=OLD.blocker AND deleted=1) BEGIN
 UPDATE work_item SET revision=revision+1 WHERE id=OLD.item;
 INSERT INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at)
 SELECT * FROM work_slots WHERE subject_id=OLD.item;
END;
