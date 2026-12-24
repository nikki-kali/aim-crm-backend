-- v47: Face ID / fingerprint sign-in (passkeys, WebAuthn).
--
-- After signing in with a password, a user can turn on quick sign-in on their
-- phone. The phone keeps the private key behind Face ID / fingerprint; this
-- table keeps only the matching public key, so a leak of it can't be used to
-- sign in. Switching the user off on the Users page (users.active = false)
-- still blocks a passkey sign-in, and deleting the user removes their passkeys.

CREATE TABLE IF NOT EXISTS user_passkeys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,   -- base64url, from the phone
  public_key    text NOT NULL,          -- base64url COSE public key
  counter       bigint NOT NULL DEFAULT 0,
  transports    text[],
  device_label  text,                   -- e.g. "iPhone", from the browser
  created_at    timestamptz DEFAULT NOW(),
  last_used_at  timestamptz
);
CREATE INDEX IF NOT EXISTS user_passkeys_user_id_idx ON user_passkeys (user_id);

-- Backend only: no policies, so the public anon key can't read or change it.
ALTER TABLE user_passkeys ENABLE ROW LEVEL SECURITY;
