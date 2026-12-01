-- Up Migration

CREATE TABLE items (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  source_id text NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  kind text NOT NULL,
  natural_key text NOT NULL,
  title text,
  body text,
  url text,
  author text,
  occurred_at timestamptz,
  updated_at timestamptz NOT NULL,
  content_hash bytea NOT NULL,
  raw jsonb,
  deleted_at timestamptz,
  -- Title words weigh A, body words B, so a title match ranks higher.
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'B')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, source_id, natural_key)
);

CREATE INDEX items_tsv_idx ON items USING gin (tsv);
CREATE INDEX items_workspace_updated_idx ON items (workspace_id, updated_at DESC, id);
-- Lets deleting a source find its items without a full scan.
CREATE INDEX items_source_idx ON items (source_id);

CREATE TABLE item_changes (
  id bigserial PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  item_id text NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  change text NOT NULL CHECK (change IN ('created', 'updated', 'deleted')),
  at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX item_changes_workspace_at_idx ON item_changes (workspace_id, at, id);
-- Lets deleting an item find its changes without a full scan.
CREATE INDEX item_changes_item_idx ON item_changes (item_id);

-- Down Migration

DROP TABLE item_changes;
DROP TABLE items;
