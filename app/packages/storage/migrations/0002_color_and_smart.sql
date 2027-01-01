CREATE TABLE smart_folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  color TEXT,
  icon TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  query_json TEXT NOT NULL CHECK (json_valid(query_json) AND json_type(query_json) = 'object'),
  created_at INTEGER NOT NULL
);

CREATE TABLE asset_colors (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  content_rev INTEGER NOT NULL CHECK (content_rev > 0),
  rank INTEGER NOT NULL CHECK (rank >= 0),
  hex TEXT NOT NULL CHECK (length(hex) = 7 AND substr(hex, 1, 1) = '#' AND substr(hex, 2) NOT GLOB '*[^0-9a-fA-F]*'),
  ok_l REAL NOT NULL,
  ok_a REAL NOT NULL,
  ok_b REAL NOT NULL,
  weight REAL NOT NULL CHECK (weight BETWEEN 0 AND 1),
  PRIMARY KEY (asset_id, rank)
);

CREATE TABLE asset_phashes (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  content_rev INTEGER NOT NULL CHECK (content_rev > 0),
  algorithm TEXT NOT NULL CHECK (length(trim(algorithm)) > 0),
  hash_blob BLOB NOT NULL CHECK (typeof(hash_blob) = 'blob' AND length(hash_blob) = 8),
  PRIMARY KEY (asset_id, algorithm)
);
