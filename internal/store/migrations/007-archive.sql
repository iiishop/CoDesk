CREATE TABLE blob(hash TEXT PRIMARY KEY CHECK(length(hash)=64),bytes INTEGER NOT NULL,mime TEXT NOT NULL,state TEXT NOT NULL,collect_after INTEGER);
CREATE TABLE revision(doc TEXT,rev INTEGER,hash TEXT NOT NULL REFERENCES blob,source TEXT NOT NULL,parser_rev TEXT NOT NULL,state TEXT NOT NULL,watermark INTEGER NOT NULL,PRIMARY KEY(doc,rev),FOREIGN KEY(doc,rev) REFERENCES document_revision(document_id,revision));
CREATE INDEX by_blob ON revision(hash);
CREATE TABLE folder(id TEXT PRIMARY KEY,parent TEXT REFERENCES folder,name TEXT NOT NULL,rev INTEGER NOT NULL DEFAULT 1,UNIQUE(parent,name));
INSERT INTO folder(id,name) VALUES('root','/');
CREATE TRIGGER folder_cycle BEFORE UPDATE OF parent ON folder BEGIN
 SELECT RAISE(ABORT,'folder cycle') WHERE OLD.id='root' OR EXISTS(
 WITH RECURSIVE ancestors(id) AS (SELECT NEW.parent UNION SELECT parent FROM folder JOIN ancestors ON folder.id=ancestors.id)
 SELECT 1 FROM ancestors WHERE id=OLD.id);
END;
CREATE TABLE entry(id TEXT PRIMARY KEY,folder TEXT NOT NULL REFERENCES folder,doc TEXT NOT NULL REFERENCES document,alias TEXT NOT NULL,rev INTEGER NOT NULL DEFAULT 1,UNIQUE(folder,alias));
CREATE TABLE archive_receipt(operation TEXT PRIMARY KEY,digest TEXT NOT NULL,result TEXT NOT NULL);
CREATE TABLE chunk(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,doc TEXT NOT NULL,rev INTEGER NOT NULL,section TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,quote_hash TEXT NOT NULL,body TEXT NOT NULL,FOREIGN KEY(doc,rev) REFERENCES revision);
CREATE INDEX chunk_doc ON chunk(doc,rev);
CREATE VIRTUAL TABLE chunk_fts USING fts5(body,tokenize='trigram');
CREATE VIRTUAL TABLE chunk_pair USING fts5(pairs,tokenize='unicode61');
CREATE VIEW current_chunk AS SELECT c.* FROM chunk c JOIN document d ON c.doc=d.id AND c.rev=d.revision JOIN revision r ON r.doc=c.doc AND r.rev=c.rev JOIN blob b ON b.hash=r.hash WHERE d.deleted=0 AND b.state='ready';
CREATE TRIGGER retire_chunks AFTER UPDATE OF revision,deleted ON document BEGIN
 DELETE FROM chunk_fts WHERE rowid IN (SELECT seq FROM chunk WHERE doc=OLD.id AND rev=OLD.revision);
 DELETE FROM chunk_pair WHERE rowid IN (SELECT seq FROM chunk WHERE doc=OLD.id AND rev=OLD.revision);
END;
CREATE TABLE embedding(space_id TEXT,input_hash TEXT,vector BLOB NOT NULL,PRIMARY KEY(space_id,input_hash));
CREATE TABLE index_job(object TEXT,rev INTEGER,chunk_hash TEXT,model_version TEXT,action TEXT,PRIMARY KEY(object,rev,chunk_hash,model_version,action));
