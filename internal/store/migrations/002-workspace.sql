CREATE TABLE entity (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('person','team','project','topic')),
  name TEXT NOT NULL, redirect_to TEXT REFERENCES entity(id), deleted INTEGER NOT NULL DEFAULT 0,
  CHECK(id <> redirect_to)
);
CREATE TABLE entity_alias (
  entity_id TEXT NOT NULL REFERENCES entity(id), alias TEXT NOT NULL, folded TEXT NOT NULL,
  scope TEXT NOT NULL, source TEXT NOT NULL, valid_from TEXT NOT NULL, valid_to TEXT NOT NULL,
  PRIMARY KEY(entity_id, folded, scope)
);
CREATE INDEX entity_alias_prefix ON entity_alias(folded);
CREATE TABLE exchange (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  occurred_at TEXT NOT NULL, context TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE exchange_revision (
  exchange_id TEXT REFERENCES exchange(id), revision INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(exchange_id,revision)
);
CREATE TABLE conversation_message (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL CHECK(position>=0),
  body TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(session_id,position)
);
CREATE TABLE exchange_participant (
  exchange_id TEXT REFERENCES exchange(id), entity_id TEXT REFERENCES entity(id),
  PRIMARY KEY(exchange_id, entity_id)
);
CREATE INDEX participant_person ON exchange_participant(entity_id, exchange_id);
CREATE TABLE document (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE document_revision (
  document_id TEXT REFERENCES document(id), revision INTEGER NOT NULL, title TEXT NOT NULL,
  markdown TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(document_id, revision)
);
CREATE TABLE evidence (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL CHECK(source_kind IN ('exchange','document','conversation_message')),
  source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL, recorded_at TEXT NOT NULL, CHECK(end_byte > start_byte AND start_byte >= 0),
  UNIQUE(source_kind,source_id,source_revision,start_byte,end_byte)
);
CREATE TABLE claim (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, subject_id TEXT NOT NULL REFERENCES entity(id),
  predicate TEXT NOT NULL, object_id TEXT REFERENCES entity(id), value TEXT NOT NULL, project_id TEXT REFERENCES entity(id),
  layer TEXT NOT NULL CHECK(layer IN ('fact','observation','inference','hypothesis')),
  status TEXT NOT NULL CHECK(status IN ('pending','confirmed','rejected','superseded')),
  valid_from TEXT NOT NULL, valid_to TEXT NOT NULL, recorded_at TEXT NOT NULL,
  supersedes_id TEXT UNIQUE REFERENCES claim(id), changed_at TEXT NOT NULL DEFAULT '',
  changed_status TEXT NOT NULL DEFAULT '', closed_valid_to TEXT NOT NULL DEFAULT '', deleted INTEGER NOT NULL DEFAULT 0,
  CHECK ((object_id IS NOT NULL) <> (value <> '')), CHECK(valid_to = '' OR valid_from < valid_to)
);
CREATE INDEX claim_subject ON claim(subject_id,predicate,recorded_at);
CREATE INDEX claim_object ON claim(object_id,predicate,recorded_at);
CREATE TABLE claim_evidence (
  claim_id TEXT REFERENCES claim(id), evidence_id TEXT REFERENCES evidence(id),
  stance TEXT NOT NULL CHECK(stance IN ('support','contradict')), PRIMARY KEY(claim_id,evidence_id,stance)
);
CREATE TABLE commitment (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, promisor_id TEXT NOT NULL REFERENCES entity(id),
  promisee_id TEXT NOT NULL REFERENCES entity(id), exchange_id TEXT REFERENCES exchange(id),
  body TEXT NOT NULL, due_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('tentative','agreed','fulfilled','cancelled')),
  evidence_id TEXT REFERENCES evidence(id), completion_evidence_id TEXT REFERENCES evidence(id),
  deleted INTEGER NOT NULL DEFAULT 0, CHECK(promisor_id <> promisee_id)
);
CREATE INDEX commitment_promisor ON commitment(promisor_id);
CREATE INDEX commitment_promisee ON commitment(promisee_id);
CREATE TABLE object_link (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
  target_kind TEXT NOT NULL, target_id TEXT NOT NULL, target_revision INTEGER NOT NULL, role TEXT NOT NULL,
  UNIQUE(source_kind,source_id,target_kind,target_id,role)
);
CREATE INDEX object_link_reverse ON object_link(target_kind,target_id);
CREATE TABLE agent_run (
  id TEXT PRIMARY KEY, page_generation INTEGER NOT NULL, host_epoch TEXT NOT NULL,
  revision INTEGER NOT NULL, kind TEXT NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','ready','failed','superseded'))
);
CREATE TABLE agent_run_source (
  run_id TEXT NOT NULL REFERENCES agent_run(id), kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(run_id,kind,id)
);
CREATE TABLE active_agent_run (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), run_id TEXT NOT NULL REFERENCES agent_run(id)
);
CREATE TABLE agent_proposal (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_run(id), revision INTEGER NOT NULL,
  kind TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','rejected')),
  result_kind TEXT NOT NULL DEFAULT '', result_id TEXT NOT NULL DEFAULT '', result_revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX agent_proposal_run ON agent_proposal(run_id);
CREATE TABLE agent_audit (
  proposal_id TEXT PRIMARY KEY REFERENCES agent_proposal(id), run_id TEXT NOT NULL REFERENCES agent_run(id),
  operation_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, decision TEXT NOT NULL, applied_payload TEXT NOT NULL, recorded_at TEXT NOT NULL
);

CREATE VIEW search_projection AS
  SELECT 'entity' AS kind, id, revision, name AS title,
    '' AS body FROM entity WHERE deleted=0 AND redirect_to IS NULL
  UNION ALL SELECT 'exchange', id, revision, title, body FROM exchange WHERE deleted=0
  UNION ALL SELECT 'document', d.id, d.revision, r.title, r.markdown FROM document d JOIN document_revision r
    ON r.document_id=d.id AND r.revision=d.revision WHERE d.deleted=0
  UNION ALL SELECT 'commitment', id, revision, body, '' FROM commitment WHERE deleted=0 AND status<>'cancelled';
CREATE VIRTUAL TABLE business_fts USING fts5(kind UNINDEXED, id UNINDEXED, title, body, tokenize='trigram');
INSERT INTO business_fts(business_fts,rank) VALUES ('secure-delete',1);
