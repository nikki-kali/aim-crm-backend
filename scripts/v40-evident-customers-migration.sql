-- v40: a read-only copy of Evident's customer list (Reports > Customer Export),
-- one row per Evident customer code. Loaded by scripts/import-evident-customers.js.
-- Used by the public Track Your Case lookup as "the email or phone on file" for
-- Evident cases. Kept apart from clients so the CRM's own contact details are
-- never overwritten.
CREATE TABLE IF NOT EXISTS evident_customers (
  code        text PRIMARY KEY,
  status      text,
  name        text,
  business    text,
  street      text,
  area        text,
  city        text,
  state       text,
  zip         text,
  phone       text,
  mobile      text,
  fax         text,
  emails      text[] NOT NULL DEFAULT '{}',
  source_file text,
  synced_at   timestamptz NOT NULL DEFAULT NOW()
);
