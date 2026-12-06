-- 添加飞书用户字段
ALTER TABLE users ADD COLUMN IF NOT EXISTS feishu_open_id VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS feishu_user_id VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS feishu_username VARCHAR(100);

-- 添加飞书消息ID字段到 signal_deliveries 表
ALTER TABLE signal_deliveries ADD COLUMN IF NOT EXISTS feishu_message_id VARCHAR(64);

-- 添加索引
CREATE INDEX IF NOT EXISTS idx_users_feishu_open_id ON users(feishu_open_id);

-- 添加推送渠道偏好字段
ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_channels JSONB NOT NULL DEFAULT '["discord"]'::jsonb;

COMMENT ON COLUMN users.feishu_open_id IS '飞书用户 open_id';
COMMENT ON COLUMN users.feishu_user_id IS '飞书用户 user_id';
COMMENT ON COLUMN users.feishu_username IS '飞书用户名';
COMMENT ON COLUMN users.notification_channels IS '推送渠道偏好: discord, feishu';
COMMENT ON COLUMN signal_deliveries.feishu_message_id IS '飞书消息ID';
