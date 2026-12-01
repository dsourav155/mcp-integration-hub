-- Up Migration

CREATE TABLE workspaces (
  id text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  prefix text NOT NULL UNIQUE CHECK (length(prefix) = 8),
  secret_hash bytea NOT NULL CHECK (length(secret_hash) = 32),
  scopes text[] NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sources (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('github', 'gcal', 'crawl')),
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'healthy', 'syncing', 'failing', 'needs_reconnect')),
  settings jsonb NOT NULL DEFAULT '{}',
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One source per workspace, kind and account. A missing account counts as a
-- value, so two account-less sources of the same kind also collide.
CREATE UNIQUE INDEX sources_workspace_kind_account_key
  ON sources (workspace_id, kind, (settings ->> 'account')) NULLS NOT DISTINCT;

-- Down Migration

DROP TABLE sources;
DROP TABLE api_keys;
DROP TABLE workspaces;
