PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS lyrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_name TEXT NOT NULL,
  artist_name TEXT NOT NULL,
  album_name TEXT,
  duration_seconds INTEGER,
  language TEXT NOT NULL DEFAULT 'und',
  plain_lyrics TEXT,
  synced_lyrics TEXT,
  has_word_sync INTEGER NOT NULL DEFAULT 0 CHECK (has_word_sync IN (0, 1)),
  rights_basis TEXT NOT NULL CHECK (rights_basis IN ('original', 'licensed', 'public_domain')),
  rights_proof_url TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(track_name, artist_name, album_name, duration_seconds, language)
);

CREATE INDEX IF NOT EXISTS idx_lyrics_lookup
  ON lyrics(track_name, artist_name, status);

CREATE INDEX IF NOT EXISTS idx_lyrics_artist
  ON lyrics(artist_name, status);

CREATE TABLE IF NOT EXISTS api_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS lyric_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lyric_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_lyric_reports_lyric ON lyric_reports(lyric_id);
