-- Safe to replay on existing installations.
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bark_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ntfy_topic VARCHAR(128);
ALTER TABLE users ADD COLUMN IF NOT EXISTS webhook_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN users.notification_channels IS 'Enabled channels: discord, feishu, email, telegram, bark, ntfy, webhook';
