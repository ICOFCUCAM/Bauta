-- JWT secret rotation (item 479). While BAUTA_JWT_SECRET_PREVIOUS is set, Bauta's connections also
-- carry the vault key the old secret gave (bauta.vault_key_previous), so vault secrets sealed with it
-- still read; `bauta rotate-jwt-secret` re-seals them with the current key (vault._rekey).
DO $vault$
DECLARE
  crypto text;
BEGIN
  IF to_regclass('vault.secrets') IS NULL THEN
    RETURN;
  END IF;
  SELECT n.nspname INTO crypto FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pgcrypto';

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION vault._decrypt(sealed bytea) RETURNS text LANGUAGE plpgsql STABLE SET search_path = '' AS $b$
    DECLARE prev text := current_setting('bauta.vault_key_previous', true);
    BEGIN
      RETURN %1$I.pgp_sym_decrypt(sealed, vault._key());
    EXCEPTION WHEN external_routine_invocation_exception OR external_routine_exception OR data_exception THEN
      IF prev IS NULL OR prev = '' THEN RAISE; END IF;
      RETURN %1$I.pgp_sym_decrypt(sealed, prev);
    END $b$;

    CREATE OR REPLACE VIEW vault.decrypted_secrets AS
      SELECT id, name, description, vault._decrypt(secret) AS decrypted_secret, created_at, updated_at
        FROM vault.secrets;

    -- Re-seals every secret the current key can't open with it, from the previous key. Returns
    -- how many were re-sealed; fails (and changes nothing) if one opens with neither key.
    CREATE OR REPLACE FUNCTION vault._rekey(previous_key text) RETURNS int LANGUAGE plpgsql SET search_path = '' AS $b$
    DECLARE
      r record;
      plain text;
      n int := 0;
    BEGIN
      FOR r IN SELECT id, secret FROM vault.secrets FOR UPDATE LOOP
        BEGIN
          PERFORM %1$I.pgp_sym_decrypt(r.secret, vault._key());
          CONTINUE;
        EXCEPTION WHEN external_routine_invocation_exception OR external_routine_exception OR data_exception THEN
          NULL;
        END;
        BEGIN
          plain := %1$I.pgp_sym_decrypt(r.secret, previous_key);
        EXCEPTION WHEN external_routine_invocation_exception OR external_routine_exception OR data_exception THEN
          RAISE EXCEPTION 'vault secret %% opens with neither the current nor the previous key', r.id;
        END;
        UPDATE vault.secrets SET secret = %1$I.pgp_sym_encrypt(plain, vault._key()) WHERE id = r.id;
        n := n + 1;
      END LOOP;
      RETURN n;
    END $b$;
  $f$, crypto);

  REVOKE ALL ON FUNCTION vault._decrypt(bytea), vault._rekey(text) FROM PUBLIC;
  GRANT SELECT ON vault.decrypted_secrets TO service_role;
  GRANT EXECUTE ON FUNCTION vault._decrypt(bytea) TO service_role;
END
$vault$;

-- One row per rotation run: when, what it re-sealed, and when the previous secret stops being needed.
CREATE TABLE IF NOT EXISTS bauta.secret_rotations (
  id           bigserial PRIMARY KEY,
  rotated_at   timestamptz NOT NULL DEFAULT now(),
  grace_until  timestamptz NOT NULL,
  resealed     jsonb NOT NULL,
  actor        text NOT NULL
);
REVOKE ALL ON bauta.secret_rotations FROM PUBLIC;
