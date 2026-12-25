import { SecretBox } from '../auth/mfa.js';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';

/**
 * Seals Edge Function secrets (M1.15, D-15). With FUNCTION_SECRETS_KEY they have a key of their own,
 * so the JWT secret (which the CLI, local projects and every token signer hold) no longer opens them,
 * and the key can be changed on its own (FUNCTION_SECRETS_KEY_PREVIOUS). Without it, they stay sealed
 * with a key derived from BAUTA_JWT_SECRET, as before.
 *
 * Opening tries the own key, then its previous one, then the JWT-derived keys, so values sealed
 * before the switch (or copied from a branch) still open; the server re-seals them at start.
 */
export class FunctionSecretBox {
  private now: SecretBox;
  private fallbacks: SecretBox[];
  readonly own: boolean;

  constructor(cfg: Pick<Config, 'jwtSecret' | 'functionSecretsKey' | 'functionSecretsKeyPrevious'>) {
    this.own = !!cfg.functionSecretsKey;
    // The JWT-derived box also opens values from BAUTA_JWT_SECRET_PREVIOUS during a rotation.
    const jwt = new SecretBox(cfg.jwtSecret, 'function-secret-encryption');
    if (cfg.functionSecretsKey) {
      this.now = new SecretBox(cfg.functionSecretsKey, 'function-secret-encryption', true);
      this.fallbacks = [
        ...(cfg.functionSecretsKeyPrevious
          ? [new SecretBox(cfg.functionSecretsKeyPrevious, 'function-secret-encryption', true)]
          : []),
        jwt,
      ];
    } else {
      this.now = jwt;
      this.fallbacks = [];
    }
  }

  seal(plain: Buffer): string {
    return this.now.seal(plain);
  }

  open(sealed: string): Buffer {
    try {
      return this.now.open(sealed);
    } catch (e) {
      for (const b of this.fallbacks)
        try {
          return b.open(sealed);
        } catch {
          /* next */
        }
      throw e;
    }
  }

  /** Whether a value is sealed with the current key. */
  current(sealed: string) {
    try {
      this.now.open(sealed);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * At start, with FUNCTION_SECRETS_KEY set: re-seal every function secret (and its history) that is
 * not yet sealed with it, in one transaction. Values that open with no key are left and counted.
 */
export async function resealFunctionSecrets(db: Database, cfg: Config) {
  const out = { resealed: 0, unreadable: 0 };
  if (!cfg.functionSecretsKey) return out;
  const box = new FunctionSecretBox(cfg);
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    for (const { table, key } of [
      { table: 'bauta.function_secrets', key: ['name'] },
      { table: 'bauta.function_secret_versions', key: ['name', 'version'] },
    ]) {
      const { rows } = await c.query(`SELECT ${key.join(', ')}, value_enc FROM ${table} FOR UPDATE`);
      for (const r of rows) {
        if (box.current(r.value_enc)) continue;
        let plain: Buffer;
        try {
          plain = box.open(r.value_enc);
        } catch {
          out.unreadable++;
          continue;
        }
        await c.query(
          `UPDATE ${table} SET value_enc = $1 WHERE ${key.map((k, i) => `${k} = $${i + 2}`).join(' AND ')}`,
          [box.seal(plain), ...key.map((k) => r[k])],
        );
        out.resealed++;
      }
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  return out;
}
