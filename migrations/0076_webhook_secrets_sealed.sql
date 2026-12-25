-- Database webhook signing secrets sealed at rest (master mandate M1.7). New and rotated secrets go
-- to secret_enc (AES-256-GCM, key derived from BAUTA_JWT_SECRET); Bauta seals the existing plain
-- values at startup and then clears them. The plain column stays, so nothing is dropped.
ALTER TABLE bauta.webhooks ADD COLUMN secret_enc text;
ALTER TABLE bauta.webhooks ALTER COLUMN secret DROP NOT NULL;
ALTER TABLE bauta.webhooks ADD CONSTRAINT webhooks_secret_present CHECK (secret IS NOT NULL OR secret_enc IS NOT NULL);
