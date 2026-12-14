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
-- Backend only: no policies, so the public anon key can't read or change it.
ALTER TABLE rep_account_series ENABLE ROW LEVEL SECURITY;

ALTER TABLE users ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;

-- James Delaney was switched off 2026-12-12 (sign-in blocked, leads unassigned).
UPDATE users SET active = false WHERE email = 'james@aimdentallab.com';

-- Series per rep. Elizabeth, 2026-12-15: follow the salesperson set in Evident
-- today; every series starts at 101; an account keeps its number when it moves
-- to another rep. In Evident, A3101 is William's and KH3101 is Yoel's; A5 is
-- Frederick's (confirmed by the owner, 2026-12-15). William and Frederick have
-- no Kings Highway series and Yoel no Aim Dental one yet: admins add those on
-- the Users page. A4 was James's (switched off), so nobody gets it.
INSERT INTO rep_account_series (user_id, brand, prefix, first_number)
SELECT u.id, s.brand, s.prefix, 101
  FROM (VALUES ('williama@aimdentallab.com', 'Aim Dental', 'A3'),
               ('frederick@aimdentallab.com', 'Aim Dental', 'A5'),
               ('yoel@khdentallab.com', 'Kings Highway', 'KH3')) AS s(email, brand, prefix)
  JOIN users u ON u.email = s.email
ON CONFLICT DO NOTHING;
