-- Telegram channel → Eitaa channel mirror (one job per post or per edit). Additive only.
CREATE TABLE IF NOT EXISTS mirror_posts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT    NOT NULL DEFAULT 'post',      -- post / edit
  tg_chat_id     INTEGER NOT NULL,
  tg_message_id  INTEGER NOT NULL,
  edit_date      INTEGER NOT NULL DEFAULT 0,           -- Telegram edit_date of an edit (0 for a post): a retried webhook is the same job
  media_group_id TEXT,
  payload        TEXT    NOT NULL,                     -- normalized Telegram post (JSON)
  status         TEXT    NOT NULL DEFAULT 'pending',   -- pending / sending / sent / failed / skipped / deleted
  progress       TEXT,                                 -- upload/resume state (JSON)
  eitaa_msg_ids  TEXT,                                 -- JSON array of Eitaa message ids
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_at        INTEGER NOT NULL DEFAULT 0,           -- ms epoch: not before
  lease_until    INTEGER NOT NULL DEFAULT 0,           -- ms epoch: claimed by a worker until
  error          TEXT,
  created_at     INTEGER NOT NULL,                     -- ms epoch
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mirror_unique ON mirror_posts(tg_chat_id, tg_message_id, kind, edit_date);
CREATE INDEX IF NOT EXISTS idx_mirror_due ON mirror_posts(status, next_at);
CREATE INDEX IF NOT EXISTS idx_mirror_group ON mirror_posts(media_group_id);
