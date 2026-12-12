CREATE TABLE IF NOT EXISTS trigger_rule(
 id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, lead INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO trigger_rule(id,lead) VALUES ('due',86400),('overdue',0),('daily',0),('change',0);
CREATE TABLE IF NOT EXISTS event_settings(
 id INTEGER PRIMARY KEY CHECK(id=1), quiet_start TEXT, quiet_end TEXT, resident INTEGER, native INTEGER
);
INSERT OR IGNORE INTO event_settings VALUES(1,'22:00','08:00',0,0);

CREATE TABLE IF NOT EXISTS schedule(
 id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL DEFAULT 'local', source_type TEXT NOT NULL DEFAULT '', source_key TEXT NOT NULL UNIQUE, rule_id TEXT NOT NULL REFERENCES trigger_rule,
 subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
 slot TEXT NOT NULL, next_fire_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'pending', batch_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS due_slots ON schedule(state,next_fire_at,id);
CREATE TABLE IF NOT EXISTS event_batch(
 id TEXT PRIMARY KEY, cutoff INTEGER NOT NULL, high_water INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS active_batch ON event_batch(closed) WHERE closed=0;
CREATE TABLE IF NOT EXISTS local_event(
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL DEFAULT 'local', provider_id TEXT NOT NULL, source_type TEXT NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1, source_key TEXT NOT NULL,
 kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, revision INTEGER NOT NULL,
 snapshot TEXT NOT NULL, occurred_at INTEGER NOT NULL, received_at INTEGER NOT NULL, outcome TEXT NOT NULL,
 UNIQUE(workspace,provider_id,source_key)
);
CREATE INDEX IF NOT EXISTS event_time ON local_event(occurred_at DESC);
CREATE INDEX IF NOT EXISTS event_object ON local_event(subject_type,subject_id);
CREATE TABLE IF NOT EXISTS inbox(
 effect_key TEXT PRIMARY KEY, event_id TEXT REFERENCES local_event, batch_id TEXT NOT NULL,
 created_at INTEGER NOT NULL, read_at INTEGER NOT NULL DEFAULT 0, summary_id TEXT NOT NULL DEFAULT '',
 count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS inbox_event ON inbox(event_id);
CREATE INDEX IF NOT EXISTS inbox_batch ON inbox(batch_id);
CREATE TABLE IF NOT EXISTS delivery(
 id TEXT PRIMARY KEY, effect_key TEXT REFERENCES inbox, channel TEXT NOT NULL,
 state TEXT NOT NULL, attempt_at INTEGER NOT NULL DEFAULT 0, error_code TEXT NOT NULL DEFAULT '',
 digest_id TEXT NOT NULL DEFAULT '', UNIQUE(effect_key,channel)
);
CREATE INDEX IF NOT EXISTS delivery_pending ON delivery(state);
CREATE INDEX IF NOT EXISTS delivery_group ON delivery(digest_id);
CREATE INDEX IF NOT EXISTS delivery_items ON inbox(summary_id);
CREATE TABLE IF NOT EXISTS event_trace(
 id INTEGER PRIMARY KEY, event_id TEXT NOT NULL REFERENCES local_event, rule_id TEXT NOT NULL,
 rule_version INTEGER NOT NULL, enabled INTEGER NOT NULL, outcome TEXT NOT NULL,
 target_type TEXT NOT NULL, target_id TEXT NOT NULL, reason_code TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trace_forward ON event_trace(event_id);
CREATE INDEX IF NOT EXISTS trace_reverse ON event_trace(target_type,target_id);
CREATE TABLE IF NOT EXISTS event_cursor(
 subject_id TEXT PRIMARY KEY, state TEXT NOT NULL, seq INTEGER NOT NULL, authorized INTEGER NOT NULL, observed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_seen(subject_id TEXT, upstream TEXT, PRIMARY KEY(subject_id,upstream));

-- Capture both directions, including proposal writes and existing M1 records.
CREATE VIEW IF NOT EXISTS commitment_slots AS
 SELECT json_array('commitment',c.id,c.revision,r.id) source_key,r.id rule_id,
 'commitment' subject_type,c.id subject_id,c.revision revision,c.status snapshot,c.due_at slot,
 unixepoch(substr(c.due_at,1,19)||'Z')-r.lead next_fire_at
 FROM commitment c CROSS JOIN trigger_rule r
 WHERE r.id IN ('due','overdue') AND c.status='agreed' AND c.deleted=0 AND c.due_at<>'';
CREATE TRIGGER IF NOT EXISTS reminder_INSERT AFTER INSERT ON commitment BEGIN
 INSERT OR IGNORE INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM commitment_slots WHERE subject_id=new.id;
END;
CREATE TRIGGER IF NOT EXISTS reminder_UPDATE AFTER UPDATE ON commitment BEGIN
 INSERT OR IGNORE INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM commitment_slots WHERE subject_id=new.id;
END;
INSERT OR IGNORE INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) SELECT * FROM commitment_slots;
