-- worker/schema.sql
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE COLLATE NOCASE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'pending',
  can_summarize INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shares (
  short_id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  title TEXT,
  url TEXT,
  created_at TEXT NOT NULL,
  summary TEXT,
  summary_json TEXT,
  meta TEXT,            -- 新增：网页元数据（JSON 对象）；既有库需 ALTER TABLE shares ADD COLUMN meta TEXT;
  r2_key TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_shares_user_id ON shares(user_id);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  llm_api_base TEXT,
  llm_api_key TEXT,
  llm_model TEXT,
  fields TEXT,          -- JSON 对象，如 {"summary":{"label":"页面总结","prompt":"...","enabled":true}, ...}
  updated_at TEXT
);

-- 登录防爆破：按维度（user:<username> / ip:<ip>）记录失败计数与窗口过期时间
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL
);
