-- 002: outreach templates + sender rotation + reels calendar (v8, 2026-11-29)
-- Run once against the live Neon database. schema.sql carries the same tables
-- for a fresh install.

CREATE TABLE IF NOT EXISTS email_templates (
  id              SERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  subject_options TEXT[] NOT NULL DEFAULT '{}',
  body            TEXT NOT NULL,
  cta             TEXT NOT NULL DEFAULT 'Get a free review — no fee, no obligation.',
  status          TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'retired')),
  created_by      TEXT NOT NULL DEFAULT 'Muse',
  approved_by     TEXT,
  approved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS senders (
  id          SERIAL PRIMARY KEY,
  from_name   TEXT NOT NULL,
  from_email  TEXT NOT NULL UNIQUE,
  daily_cap   INTEGER NOT NULL DEFAULT 40 CHECK (daily_cap >= 0),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outreach_log (
  id           SERIAL PRIMARY KEY,
  contact_id   INTEGER NOT NULL REFERENCES contacts (id),
  template_id  INTEGER NOT NULL REFERENCES email_templates (id),
  sender_id    INTEGER NOT NULL REFERENCES senders (id),
  resend_id    TEXT,
  status       TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  sent_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contact_id, template_id)
);
CREATE INDEX IF NOT EXISTS outreach_log_sent_at_idx ON outreach_log (sent_at);

CREATE TABLE IF NOT EXISTS reels (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  file_url    TEXT NOT NULL,          -- GitHub raw URL or repo path of the video
  caption     TEXT NOT NULL,          -- keyword-heavy caption
  status      TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'promote', 'retired')),
  created_by  TEXT NOT NULL DEFAULT 'Muse',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS post_schedule (
  id             SERIAL PRIMARY KEY,
  reel_id        INTEGER NOT NULL REFERENCES reels (id),
  platform       TEXT NOT NULL DEFAULT 'tiktok',
  scheduled_for  TIMESTAMPTZ NOT NULL,
  buffer_post_id TEXT,
  status         TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'scheduled', 'posted', 'failed')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS post_schedule_when_idx ON post_schedule (scheduled_for);

CREATE TABLE IF NOT EXISTS reel_stats (
  id          SERIAL PRIMARY KEY,
  reel_id     INTEGER NOT NULL REFERENCES reels (id),
  views       INTEGER NOT NULL DEFAULT 0,
  likes       INTEGER NOT NULL DEFAULT 0,
  shares      INTEGER NOT NULL DEFAULT 0,
  saves       INTEGER NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
