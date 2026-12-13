-- Sparse grants. An absent root binding means owner only and no processing,
-- including content that predates this migration. Never copy original material.
CREATE TABLE access_policy (
 version INTEGER PRIMARY KEY,
 policy TEXT NOT NULL CHECK(json_valid(policy)),
 actor TEXT NOT NULL CHECK(actor IN ('migration','owner')),
 recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO access_policy(version,policy,actor) VALUES(1,'{}','migration');

CREATE TABLE access_epoch(id INTEGER PRIMARY KEY CHECK(id=1), value INTEGER NOT NULL);
INSERT INTO access_epoch VALUES(1,1);
CREATE TRIGGER access_entity_INSERT AFTER INSERT ON entity BEGIN
 UPDATE access_epoch SET value=value+1;
END;
CREATE TRIGGER access_entity_UPDATE AFTER UPDATE ON entity BEGIN
 UPDATE access_epoch SET value=value+1;
END;
CREATE TRIGGER access_entity_DELETE AFTER DELETE ON entity BEGIN
 UPDATE access_epoch SET value=value+1;
END;
CREATE TRIGGER access_entity_affiliation_INSERT AFTER INSERT ON entity_affiliation BEGIN
 UPDATE access_epoch SET value=value+1;
END;
CREATE TRIGGER access_entity_affiliation_UPDATE AFTER UPDATE ON entity_affiliation BEGIN
 UPDATE access_epoch SET value=value+1;
END;
CREATE TRIGGER access_entity_affiliation_DELETE AFTER DELETE ON entity_affiliation BEGIN
 UPDATE access_epoch SET value=value+1;
END;
