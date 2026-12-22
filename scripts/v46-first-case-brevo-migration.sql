-- v46: first case -> Brevo (services/firstCaseBrevo.js).
--
-- One row per Evident account the CRM has added to the media@ Brevo account
-- after its first case, so an account is only ever added once. The Brevo
-- automation on the brand's first-case list sends the Book and Track Online
-- email. Delete a row to have that account added again next morning.

CREATE TABLE IF NOT EXISTS first_case_brevo (
  code         text PRIMARY KEY,
  brand        text NOT NULL CHECK (brand IN ('AIM', 'KH')),
  first_booked date NOT NULL,
  emails       text[] NOT NULL,
  list_ids     int[] NOT NULL,
  added_at     timestamptz NOT NULL DEFAULT NOW()
);

-- Backend-only table (see v44).
ALTER TABLE first_case_brevo ENABLE ROW LEVEL SECURITY;
