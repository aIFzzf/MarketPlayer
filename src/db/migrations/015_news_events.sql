ALTER TABLE news_items ADD COLUMN IF NOT EXISTS event_key TEXT;
CREATE INDEX IF NOT EXISTS idx_news_event_time ON news_items(event_key, published_at) WHERE event_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS news_event_revisions (
  revision TEXT PRIMARY KEY,
  news_item_id UUID NOT NULL REFERENCES news_items(id) ON DELETE CASCADE
);
