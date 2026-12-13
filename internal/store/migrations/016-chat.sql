-- No raw prompts, answers or credentials. The proposal and completed state
-- commit together. An interrupted dispatch is never replayed on startup.
CREATE TABLE agent_chat_receipt(
 task TEXT PRIMARY KEY,
 state TEXT NOT NULL CHECK(state IN ('running','completed','failed','unknown')),
 session TEXT NOT NULL, channel TEXT NOT NULL, version TEXT NOT NULL,
 sources TEXT NOT NULL CHECK(json_valid(sources)),
 batch TEXT UNIQUE
);
