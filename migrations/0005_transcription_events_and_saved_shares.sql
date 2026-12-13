-- Aggregate operational outcomes without recording visitors or authorization material.
CREATE TABLE IF NOT EXISTS transcription_events (
  hour INTEGER NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count >= 0),
  PRIMARY KEY(hour, event)
);
-- Bookmarks refer only to separately published links, never private transcription jobs.
CREATE TABLE IF NOT EXISTS saved_shares (
  owner TEXT NOT NULL,
  share TEXT NOT NULL CHECK(length(share) = 32 AND share NOT GLOB '*[^a-f0-9]*'),
  saved_at INTEGER NOT NULL,
  PRIMARY KEY(owner, share)
);
