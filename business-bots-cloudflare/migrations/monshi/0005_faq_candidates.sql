-- FAQ suggestions extracted from past chats (/faq_learn); the owner approves each one. Additive only.
CREATE TABLE IF NOT EXISTS faq_candidates (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  question       TEXT    NOT NULL,
  answer         TEXT    NOT NULL,
  keywords       TEXT,
  frequency      INTEGER NOT NULL DEFAULT 1,
  contains_price INTEGER NOT NULL DEFAULT 0,
  status         TEXT    NOT NULL DEFAULT 'pending',   -- pending / approving / approved / rejected (review); raw / merged / stale (job internals)
  faq_id         INTEGER,
  created_at     TEXT,
  updated_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_faqcand_status ON faq_candidates(status, id);
