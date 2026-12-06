-- 给 users 表增加 email 字段
ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(254);
