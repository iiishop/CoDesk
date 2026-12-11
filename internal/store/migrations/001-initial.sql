CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE VIRTUAL TABLE workspace_fts USING fts5(body, tokenize = 'trigram');
