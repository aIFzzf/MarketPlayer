ALTER TABLE users ALTER COLUMN discord_user_id DROP NOT NULL;
ALTER TABLE users ALTER COLUMN discord_username DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email)) WHERE email IS NOT NULL;
