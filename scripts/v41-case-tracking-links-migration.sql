-- v41: private tracking links and opt-in status emails for Evident cases
-- (routes/trackCase.js, services/caseTracking.js, services/caseStatusEmails.js).

-- A random code per case, made the first time the case is looked up. The
-- website opens a case straight from aimdentallab.com/track-case?c=<code>.
-- Setting it back to NULL switches a forwarded link off; the next lookup
-- makes a new one.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS tracking_token text;
CREATE UNIQUE INDEX IF NOT EXISTS cases_tracking_token_key ON cases (tracking_token) WHERE tracking_token IS NOT NULL;

-- One row per email that asked for updates on a case. last_state is what the
-- last email (or the sign-up) showed, e.g. "In Production|hold"; an email goes
-- out only when the case's state differs from it.
CREATE TABLE IF NOT EXISTS case_status_subscriptions (
  id                bigserial PRIMARY KEY,
  case_id           uuid NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  email             text NOT NULL,
  unsubscribe_token text NOT NULL UNIQUE,
  last_state        text,
  created_at        timestamptz NOT NULL DEFAULT NOW(),
  last_notified_at  timestamptz,
  unsubscribed_at   timestamptz,
  UNIQUE (case_id, email)
);
CREATE INDEX IF NOT EXISTS case_status_subscriptions_active ON case_status_subscriptions (case_id) WHERE unsubscribed_at IS NULL;
