-- Up Migration

-- Webhook deliveries land here before any tenant is known, so there is no
-- workspace_id yet; the processor maps each delivery to its source.
CREATE TABLE inbox (
  id bigserial PRIMARY KEY,
  provider text NOT NULL,
  delivery_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  headers jsonb NOT NULL DEFAULT '{}',
  body bytea NOT NULL,
  processed_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, delivery_id)
);

CREATE INDEX inbox_unprocessed_idx ON inbox (processed_at) WHERE processed_at IS NULL;

CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_undelivered_idx ON outbox (delivered_at) WHERE delivered_at IS NULL;

CREATE TABLE sync_cursors (
  source_id text PRIMARY KEY REFERENCES sources (id) ON DELETE CASCADE,
  cursor jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- AES-256-GCM: 12-byte nonce, 16-byte tag. Plaintext is never stored.
CREATE TABLE credentials (
  source_id text PRIMARY KEY REFERENCES sources (id) ON DELETE CASCADE,
  kid text NOT NULL,
  nonce bytea NOT NULL CHECK (length(nonce) = 12),
  ciphertext bytea NOT NULL,
  tag bytea NOT NULL CHECK (length(tag) = 16),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crawl_pages (
  source_id text NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  url text NOT NULL,
  etag text,
  last_modified text,
  content_hash bytea,
  last_fetched_at timestamptz,
  failures int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, url)
);

CREATE TABLE oauth_states (
  state text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  code_verifier_enc bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- No foreign key on purpose: the audit trail must outlive the workspace it
-- describes, and failed logins may have no workspace at all.
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  workspace_id text,
  actor text NOT NULL,
  action text NOT NULL,
  target text,
  result text NOT NULL,
  request_id text,
  at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP;
END;
$$;

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

-- Down Migration

DROP TABLE audit_log;
DROP FUNCTION audit_log_append_only();
DROP TABLE oauth_states;
DROP TABLE crawl_pages;
DROP TABLE credentials;
DROP TABLE sync_cursors;
DROP TABLE outbox;
DROP TABLE inbox;
