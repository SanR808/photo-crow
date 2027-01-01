CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE kv_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE assets (
  docid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  rel_path TEXT NOT NULL,
  rel_path_raw TEXT NOT NULL,
  rel_path_ci TEXT NOT NULL,
  file_name TEXT NOT NULL,
  ext TEXT NOT NULL,
  media_kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size >= 0),
  file_mtime_ms INTEGER NOT NULL,
  file_identity TEXT,
  width INTEGER CHECK (width > 0),
  height INTEGER CHECK (height > 0),
  duration_ms INTEGER CHECK (duration_ms >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  content_rev INTEGER NOT NULL DEFAULT 1 CHECK (content_rev > 0),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'missing')),
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  rating INTEGER NOT NULL DEFAULT 0 CHECK (rating BETWEEN 0 AND 5),
  reviewed_at INTEGER,
  is_trashed INTEGER NOT NULL DEFAULT 0 CHECK (is_trashed IN (0, 1)),
  trashed_at INTEGER,
  trash_sha256 TEXT,
  trash_snapshot_json TEXT CHECK (json_valid(trash_snapshot_json) OR trash_snapshot_json IS NULL),
  added_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  extra_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(extra_json)),
  CHECK ((is_trashed = 0 AND trashed_at IS NULL AND trash_sha256 IS NULL AND trash_snapshot_json IS NULL)
      OR (is_trashed = 1 AND trashed_at IS NOT NULL AND trash_sha256 IS NOT NULL AND trash_snapshot_json IS NOT NULL
          AND length(trash_sha256) = 64 AND trash_sha256 NOT GLOB '*[^0-9a-f]*'))
);
CREATE UNIQUE INDEX uq_assets_present_path ON assets(rel_path_ci) WHERE status = 'ok';
CREATE INDEX idx_assets_hash ON assets(sha256, status);
CREATE INDEX idx_assets_missing ON assets(rel_path_ci) WHERE status = 'missing';
CREATE INDEX idx_assets_feed ON assets(is_trashed, added_at DESC, docid DESC);
CREATE INDEX idx_assets_inbox ON assets(added_at DESC, docid DESC)
  WHERE reviewed_at IS NULL AND is_trashed = 0;
CREATE INDEX idx_assets_kind ON assets(media_kind);
CREATE INDEX idx_assets_rating ON assets(rating);

CREATE TABLE asset_sources (
  id TEXT PRIMARY KEY NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'page',
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  added_at INTEGER NOT NULL,
  UNIQUE (asset_id, url)
);
CREATE UNIQUE INDEX uq_primary_source ON asset_sources(asset_id) WHERE is_primary = 1;
CREATE INDEX idx_sources_domain ON asset_sources(domain, asset_id);

CREATE VIRTUAL TABLE assets_fts USING fts5(
  title, notes, author, source_urls, file_name, tags_text,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE assets_trigram_fts USING fts5(
  file_name, title, tokenize = 'trigram'
);

CREATE TABLE folders (
  id TEXT PRIMARY KEY NOT NULL,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT,
  icon TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX idx_folders_parent ON folders(parent_id, sort_order);

CREATE TABLE asset_folders (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (asset_id, folder_id)
);
CREATE INDEX idx_folder_members ON asset_folders(folder_id, asset_id);

CREATE TABLE tag_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE CHECK (length(trim(name_norm)) > 0),
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE tags (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE CHECK (length(trim(name_norm)) > 0),
  group_id TEXT REFERENCES tag_groups(id) ON DELETE SET NULL,
  color TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE asset_tags (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'ai', 'eagle')),
  confidence REAL CHECK (confidence BETWEEN 0 AND 1),
  PRIMARY KEY (asset_id, tag_id)
);
CREATE INDEX idx_tag_members ON asset_tags(tag_id, asset_id);

CREATE TABLE file_ops (
  op_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('import', 'adopt', 'purge')),
  asset_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('planned', 'staged', 'published', 'dispatching', 'done', 'attention', 'cancelled')),
  result_asset_id TEXT,
  outcome TEXT CHECK (outcome IN
    ('imported', 'adopted', 'source_added', 'skipped', 'opened', 'purged', 'cancelled')),
  pairing_id TEXT,
  target_path_ci TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (state = 'done' AND outcome IS NOT NULL AND outcome IN
      ('imported', 'adopted', 'source_added', 'purged'))
    OR (state = 'cancelled' AND outcome IS NOT NULL AND outcome IN
      ('skipped', 'opened', 'cancelled'))
    OR (state NOT IN ('done', 'cancelled') AND outcome IS NULL)
  )
);
CREATE UNIQUE INDEX uq_op_target ON file_ops(target_path_ci)
  WHERE target_path_ci IS NOT NULL AND state NOT IN ('done', 'cancelled');
CREATE UNIQUE INDEX uq_op_asset ON file_ops(asset_id)
  WHERE state NOT IN ('done', 'cancelled');
CREATE INDEX idx_ops_batch ON file_ops(batch_id, created_at);
CREATE INDEX idx_ops_state ON file_ops(state, updated_at);

CREATE TABLE fs_conflicts (
  id TEXT PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  candidates_json TEXT NOT NULL CHECK (json_valid(candidates_json)),
  detected_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX idx_conflicts_open ON fs_conflicts(detected_at) WHERE resolved_at IS NULL;
