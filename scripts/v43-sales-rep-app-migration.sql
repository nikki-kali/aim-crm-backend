-- v43: Sales rep app (docs/superpowers/specs/2026-12-12-sales-rep-app-design.md).
--
-- Each rep has an Evident account-number series per brand (e.g. A3 for Aim
-- Dental, KH3 for Kings Highway). A lead gets the next number in its rep's
-- series when it's added (or, for older leads, the first time it moves past
-- "Lead"). A rep can mark a lead Won, but it only counts once Evident's
-- reports show a case booked under that lead's account number.
-- users.active lets an admin switch a rep off without deleting their history.

ALTER TABLE leads ADD COLUMN IF NOT EXISTS evident_customer_code text;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS won_marked_at timestamptz;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS won_confirmed_at timestamptz;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS address text;

CREATE UNIQUE INDEX IF NOT EXISTS leads_evident_customer_code_uniq
  ON leads (evident_customer_code) WHERE evident_customer_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS rep_account_series (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand        text NOT NULL CHECK (brand IN ('Aim Dental', 'Kings Highway')),
  prefix       text NOT NULL UNIQUE,
  first_number int  NOT NULL DEFAULT 101,
  created_at   timestamptz DEFAULT NOW(),
  UNIQUE (user_id, brand)
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;

-- James Delaney was switched off 2026-12-12 (sign-in blocked, leads unassigned).
UPDATE users SET active = false WHERE email = 'james@aimdentallab.com';

-- No series rows yet: waiting on Elizabeth for each rep's numbers. Admins
-- enter them on the Users page.
