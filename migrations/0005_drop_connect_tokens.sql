-- Up Migration

-- Connect tokens guarded the Google start link before API keys existed.
-- Starting a connection now takes an admin API key (or the owner's CLI), so
-- the second kind of bearer credential goes away.
DROP TABLE connect_tokens;

-- Down Migration

CREATE TABLE connect_tokens (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX connect_tokens_workspace_idx ON connect_tokens (workspace_id);
