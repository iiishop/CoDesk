CREATE TABLE insight_rule(
 id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL,
 enabled INTEGER NOT NULL, channel TEXT NOT NULL, frequency TEXT NOT NULL,
 last_attempt INTEGER NOT NULL
);
INSERT INTO insight_rule VALUES(1,1,0,'','daily',0);

-- Capture current heads only. A consumed head stays consumed on replay.
CREATE TABLE insight_event(
 kind TEXT NOT NULL, object TEXT NOT NULL, revision INTEGER NOT NULL,
 pending INTEGER NOT NULL, PRIMARY KEY(kind,object)
);
CREATE TABLE insight_run(
 id TEXT PRIMARY KEY, attempted INTEGER NOT NULL, rule_version INTEGER NOT NULL,
 channel TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL, refs TEXT NOT NULL,
 stamp TEXT NOT NULL, suggestion TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX insight_active ON insight_run(state) WHERE state='visible';

-- The access fingerprint changes on either policy or directory edits.
CREATE TRIGGER insight_policy AFTER INSERT ON access_policy BEGIN
 UPDATE insight_run SET state='withdrawn',suggestion='' WHERE state='visible';
END;
CREATE TRIGGER insight_directory AFTER UPDATE ON access_epoch BEGIN
 UPDATE insight_run SET state='withdrawn',suggestion='' WHERE state='visible';
END;
CREATE TRIGGER insight_target AFTER UPDATE OF value ON settings
 WHEN new.key='m1.model' AND old.value<>new.value AND (SELECT enabled FROM insight_rule)
 BEGIN
 UPDATE insight_rule SET enabled=0,channel='',version=version+1;
 UPDATE insight_event SET pending=0;
 UPDATE insight_run SET state='withdrawn',suggestion='' WHERE state='visible';
END;
