-- worker/schema.sql (v2 单人自托管精简结构)

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  pwd_epoch TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS shares (
  short_id TEXT PRIMARY KEY,
  title TEXT,
  url TEXT,
  created_at TEXT NOT NULL,
  summary TEXT,
  meta TEXT,
  r2_key TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shares_created_at ON shares(created_at DESC);

-- 登录防爆破：按客户端 IP 记录失败计数与窗口过期时间
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_expires_at ON login_attempts(expires_at);
