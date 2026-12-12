CREATE TABLE IF NOT EXISTS canvas (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL, cursor INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS canvas_element (
 canvas_id TEXT REFERENCES canvas(id) ON DELETE CASCADE, id TEXT NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(canvas_id,id)
);
-- Steps left of the cursor hold inverse patches. Steps to its right hold redo patches.
CREATE TABLE IF NOT EXISTS canvas_history (
 canvas_id TEXT REFERENCES canvas(id) ON DELETE CASCADE, step INTEGER NOT NULL, patch TEXT NOT NULL,
 PRIMARY KEY(canvas_id,step)
);
-- Receipts outlive deletion to prevent a delayed retry from recreating a canvas.
CREATE TABLE IF NOT EXISTS canvas_op (
 id TEXT PRIMARY KEY, digest TEXT NOT NULL, canvas_id TEXT NOT NULL, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS asset (
 hash TEXT PRIMARY KEY, mime TEXT NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL,
 bytes INTEGER NOT NULL, state TEXT NOT NULL, collect_after INTEGER, snapshot_only INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_ref (
 canvas_id TEXT REFERENCES canvas(id) ON DELETE CASCADE, step INTEGER NOT NULL,
 element_id TEXT NOT NULL, hash TEXT NOT NULL REFERENCES asset(hash),
 PRIMARY KEY(canvas_id,step,element_id)
);
CREATE INDEX IF NOT EXISTS asset_by_hash ON asset_ref(hash);
CREATE TRIGGER IF NOT EXISTS asset_hold AFTER INSERT ON asset_ref BEGIN
 UPDATE asset SET collect_after=NULL WHERE hash=NEW.hash;
END;
CREATE TRIGGER IF NOT EXISTS asset_release AFTER DELETE ON asset_ref
 WHEN NOT EXISTS(SELECT 1 FROM asset_ref WHERE hash=OLD.hash) BEGIN
 UPDATE asset SET collect_after=unixepoch()+86400 WHERE hash=OLD.hash;
END;

CREATE TABLE IF NOT EXISTS canvas_widget (
 canvas_id TEXT REFERENCES canvas(id) ON DELETE CASCADE, element_id TEXT NOT NULL,
 rev INTEGER NOT NULL, tree TEXT NOT NULL, PRIMARY KEY(canvas_id,element_id,rev)
);
CREATE TABLE IF NOT EXISTS canvas_action (
 request_id TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, target_id TEXT NOT NULL, revision INTEGER NOT NULL
);
