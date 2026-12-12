ALTER TABLE field_def ADD COLUMN enum_values TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(enum_values));
CREATE TABLE field_reference(
 record_id TEXT, rev INTEGER, key TEXT, target_kind TEXT NOT NULL,target_id TEXT NOT NULL,target_rev INTEGER NOT NULL,
 PRIMARY KEY(record_id,rev,key),
 FOREIGN KEY(record_id,rev,key) REFERENCES field_value,
 FOREIGN KEY(target_kind,target_id) REFERENCES object_ref(kind,id));
CREATE INDEX field_reverse ON field_reference(target_kind,target_id);
CREATE TRIGGER field_protect BEFORE UPDATE OF deleted ON object_ref
 WHEN NEW.deleted=1 AND EXISTS(
 SELECT 1 FROM field_reference f JOIN knowledge_record r ON r.id=f.record_id AND r.rev=f.rev
 WHERE f.target_kind=NEW.kind AND f.target_id=NEW.id AND r.state='active')
 BEGIN SELECT RAISE(ABORT,'active record reference'); END;
ALTER TABLE object_link ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
INSERT INTO object_ref SELECT 'object_link',id,rev,0 FROM object_link;
CREATE TRIGGER link_insert AFTER INSERT ON object_link BEGIN
 INSERT INTO object_ref VALUES('object_link',NEW.id,NEW.rev,0);
END;
CREATE TRIGGER link_update AFTER UPDATE ON object_link BEGIN
 UPDATE object_ref SET head_rev=NEW.rev WHERE kind='object_link' AND id=NEW.id;
END;
CREATE TRIGGER link_delete AFTER DELETE ON object_link BEGIN
 UPDATE object_ref SET head_rev=OLD.rev+1,deleted=1 WHERE kind='object_link' AND id=OLD.id;
END;
