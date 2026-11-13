-- Featured accounts for the home page carousel, and their logos.
-- Both live in D1: the logos are small (a few KB each), so they are stored as BLOBs in their own table rather than
-- in a bucket (R2 is not enabled on this account), and are served by /api/featured-logo/<username>/.

CREATE TABLE IF NOT EXISTS featured_profiles (
  username           TEXT PRIMARY KEY,
  display_name       TEXT NOT NULL,
  category           TEXT NOT NULL,
  country            TEXT,
  -- Shown until (or unless) real follower data has been stored for the account.
  fallback_followers TEXT NOT NULL,
  position           INTEGER NOT NULL,
  active             INTEGER NOT NULL DEFAULT 1,
  -- Real data, filled by scripts/populate-featured-profiles.mjs.
  full_name          TEXT,
  followers          INTEGER,
  is_verified        INTEGER NOT NULL DEFAULT 0,
  profile_category   TEXT,
  updated_at         TEXT
);

CREATE INDEX IF NOT EXISTS featured_profiles_position ON featured_profiles (active, position);

-- One logo per account. Kept apart from the profile rows so listing the carousel never reads image bytes.
CREATE TABLE IF NOT EXISTS featured_logos (
  username     TEXT PRIMARY KEY REFERENCES featured_profiles (username) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  data         BLOB NOT NULL,
  updated_at   TEXT NOT NULL
);

INSERT OR IGNORE INTO featured_profiles (username, display_name, category, country, fallback_followers, position) VALUES
  ('natgeo', 'National Geographic', 'Magazine and media brand', 'United States', '270M', 1),
  ('nike', 'Nike', 'Sportswear multinational', 'United States', '305M', 2),
  ('youtube', 'YouTube', 'Video platform', 'United States', '85M', 3),
  ('nba', 'NBA', 'Basketball league', 'United States', '85M', 4),
  ('nasa', 'NASA', 'Space agency', 'United States', '120M', 5),
  ('netflix', 'Netflix', 'Streaming entertainment', 'United States', '40M', 6),
  ('samsung', 'Samsung', 'Electronics multinational', 'South Korea', '35M', 7),
  ('espn', 'ESPN', 'Sports media network', 'United States', '50M', 8),
  ('marvel', 'Marvel', 'Entertainment and comics brand', 'United States', '60M', 9),
  ('cnn', 'CNN', 'News network', 'United States', '18M', 10),
  ('disney', 'Disney', 'Entertainment and media conglomerate', 'United States', '65M', 11),
  ('victoriassecret', 'Victoria''s Secret', 'Lingerie and fashion brand', 'United States', '70M', 12),
  ('cocacola', 'Coca-Cola', 'Beverage multinational', 'United States', '110M', 13),
  ('ufc', 'UFC', 'Mixed martial arts promotion', 'United States', '55M', 14),
  ('playstation', 'PlayStation', 'Gaming brand', 'Japan', '40M', 15),
  ('zara', 'ZARA', 'Fashion retailer', 'Spain', '60M', 16),
  ('louisvuitton', 'Louis Vuitton', 'Luxury fashion house', 'France', '65M', 17),
  ('sportscenter', 'SportsCenter', 'Sports news show', 'United States', '35M', 18),
  ('nfl', 'NFL', 'American football league', 'United States', '40M', 19),
  ('chanelofficial', 'Chanel', 'Luxury fashion house', 'France', '60M', 20);
