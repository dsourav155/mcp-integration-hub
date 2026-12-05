-- Up Migration

-- One-time links that let the owner start an OAuth connection before API
-- keys exist. Only the sha256 of the token is stored; each one works once
-- and expires after 10 minutes.
CREATE TABLE connect_tokens (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX connect_tokens_workspace_idx ON connect_tokens (workspace_id);

-- Down Migration

DROP TABLE connect_tokens;
