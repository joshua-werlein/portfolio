-- Baseline: the leads table as it already exists in production (created manually
-- from the Worker header comment). IF NOT EXISTS makes this a no-op remotely, so
-- `wrangler d1 migrations apply DB --remote` can adopt migration tracking safely.
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT,
  message TEXT NOT NULL,
  status TEXT DEFAULT 'new',
  notes TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
