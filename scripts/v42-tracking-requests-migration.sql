-- v42: case tracking for website pickup requests and scanned cases
-- (services/caseTrackingRequests.js).
--
-- A doctor who schedules a pickup or submits a scan on the website gets, the
-- morning after each case is entered in Evident, an email with that case's
-- number, tracking link and code. Only the practice's cases booked from the
-- request day to 7 days after it (starts_on..ends_on) count.

CREATE TABLE IF NOT EXISTS tracking_requests (
  id                bigserial PRIMARY KEY,
  lead_id           uuid NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('pickup', 'scan')),
  brand             text NOT NULL DEFAULT 'Aim Dental',
  email             text NOT NULL,
  phone             text,
  starts_on         date NOT NULL,
  ends_on           date NOT NULL,
  unsubscribe_token text NOT NULL UNIQUE,
  unsubscribed_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tracking_requests_active ON tracking_requests (ends_on) WHERE unsubscribed_at IS NULL;

-- Which cases were sent to which request (one email per case per address).
CREATE TABLE IF NOT EXISTS tracking_request_cases (
  request_id  bigint NOT NULL REFERENCES tracking_requests(id) ON DELETE CASCADE,
  case_id     uuid NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  notified_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (request_id, case_id)
);
CREATE INDEX IF NOT EXISTS tracking_request_cases_case ON tracking_request_cases (case_id);

-- Status emails that came from a request (so "stop" on the request also stops them).
ALTER TABLE case_status_subscriptions ADD COLUMN IF NOT EXISTS request_id bigint REFERENCES tracking_requests(id) ON DELETE SET NULL;
