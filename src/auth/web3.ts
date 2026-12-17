import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import type pg from 'pg';
import type { Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { upsertExternalUser } from './oauth.js';
import { safeRedirect } from './otp.js';
import { isBanned, sha256 } from './users.js';

/**
 * Web3 sign-in (gap batch 6): a wallet signs a Sign-In with Ethereum (EIP-4361) or Sign-In with
 * Solana message, and the signature proves control of the address. No email; the identity is
 * `web3` with id `<chain>:<address>`.
 */

export type Chain = 'ethereum' | 'solana';

/** How long after "Issued At" a message may still be used, and how far ahead a clock may run. */
const MAX_AGE_SEC = 600;
const CLOCK_SKEW_SEC = 60;

export interface SignInMessage {
  domain: string;
  chain: Chain;
  address: string;
  statement?: string;
  fields: Record<string, string>;
}

/** Parse an EIP-4361 style message (the Solana form is the same apart from the account line). */
export function parseSignInMessage(message: string): SignInMessage {
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  const head = /^(\S+) wants you to sign in with your (Ethereum|Solana) account:$/.exec(lines[0] ?? '');
  if (!head) throw new ApiError(400, 'Not a Sign-In with Ethereum/Solana message', 'web3_invalid_message');
  const address = (lines[1] ?? '').trim();
  const fields: Record<string, string> = {};
  const statement: string[] = [];
  for (const line of lines.slice(2)) {
    const kv = /^(URI|Version|Chain ID|Nonce|Issued At|Expiration Time|Not Before|Request ID): (.+)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
    else if (line.trim() && !line.startsWith('- ') && line !== 'Resources:' && !Object.keys(fields).length)
      statement.push(line);
  }
  return {
    domain: head[1],
    chain: head[2] === 'Ethereum' ? 'ethereum' : 'solana',
    address,
    statement: statement.join('\n') || undefined,
    fields,
  };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}
export function base58Encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    out = '1' + out;
  }
  return out;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The Ethereum address that signed an EIP-191 personal message (signature r || s || v, hex). */
export function recoverEthereumAddress(message: string, signature: string): string {
  const sig = Buffer.from(signature.replace(/^0x/, ''), 'hex');
  if (sig.length !== 65) throw new ApiError(400, 'An Ethereum signature is 65 bytes (hex)', 'web3_invalid_signature');
  const msg = Buffer.from(message, 'utf8');
  const digest = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, 'utf8'), msg]));
  const v = sig[64] >= 27 ? sig[64] - 27 : sig[64];
  if (v !== 0 && v !== 1) throw new ApiError(400, 'Invalid signature recovery id', 'web3_invalid_signature');
  try {
    const recovered = secp256k1.recoverPublicKey(Uint8Array.from([v, ...sig.subarray(0, 64)]), digest, {
      prehash: false,
    });
    const uncompressed = secp256k1.Point.fromBytes(recovered).toBytes(false);
    return `0x${hex(keccak_256(uncompressed.subarray(1)).subarray(12))}`;
  } catch {
    throw new ApiError(400, 'The signature does not verify', 'web3_invalid_signature');
  }
}

/** Decode a Solana signature: base58 (wallet adapters), base64, or hex. */
function solanaSignature(s: string): Uint8Array {
  if (/^0x[0-9a-f]{128}$/i.test(s)) return Buffer.from(s.slice(2), 'hex');
  if (/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s)) {
    const b = base58Decode(s);
    if (b.length === 64) return b;
  }
  const b = Buffer.from(s, 'base64');
  if (b.length === 64) return b;
  throw new ApiError(400, 'A Solana signature is 64 bytes (base58, base64 or hex)', 'web3_invalid_signature');
}

/** Registers POST /auth/v1/token?grant_type=web3 {chain, message, signature}. */
export function web3Grant(ctx: Ctx) {
  const { db, cfg } = ctx;

  ctx.auth.grants.set('web3', async (req, body) => {
    const chain = body.chain;
    if (chain !== 'ethereum' && chain !== 'solana')
      throw new ApiError(400, 'chain must be ethereum or solana', 'validation_failed');
    if (!cfg.auth.web3[chain])
      throw new ApiError(
        422,
        `Sign in with ${chain === 'ethereum' ? 'Ethereum' : 'Solana'} is turned off (AUTH_WEB3_${chain.toUpperCase()}_ENABLED)`,
        'web3_provider_disabled',
      );
    const message = body.message;
    const signature = body.signature;
    if (typeof message !== 'string' || message.length > 4000 || typeof signature !== 'string' || signature.length > 300)
      throw new ApiError(400, 'message and signature are required', 'validation_failed');

    const m = parseSignInMessage(message);
    if (m.chain !== chain)
      throw new ApiError(400, `The message is for ${m.chain}, not ${chain}`, 'web3_invalid_message');

    // The message must name this project's site, or the signature could be replayed from another one.
    const uri = m.fields.URI;
    if (!uri || safeRedirect(cfg.auth, uri) !== uri)
      throw new ApiError(
        400,
        'The message URI is not this project’s site or an allowed redirect URL',
        'web3_invalid_message',
      );
    if (m.domain !== new URL(uri).host)
      throw new ApiError(400, 'The message domain does not match its URI', 'web3_invalid_message');
    if (m.fields.Version !== '1') throw new ApiError(400, 'Version must be 1', 'web3_invalid_message');
    if (!m.fields.Nonce || !/^[A-Za-z0-9]{8,}$/.test(m.fields.Nonce))
      throw new ApiError(400, 'The message needs a nonce (8+ letters and digits)', 'web3_invalid_message');
    const now = Date.now();
    const issued = Date.parse(m.fields['Issued At'] ?? '');
    if (!Number.isFinite(issued) || issued > now + CLOCK_SKEW_SEC * 1000 || now - issued > MAX_AGE_SEC * 1000)
      throw new ApiError(400, `Issued At must be within the last ${MAX_AGE_SEC / 60} minutes`, 'web3_invalid_message');
    const expires = m.fields['Expiration Time'] ? Date.parse(m.fields['Expiration Time']) : NaN;
    if (m.fields['Expiration Time'] && (!Number.isFinite(expires) || expires <= now))
      throw new ApiError(400, 'The message has expired', 'web3_invalid_message');
    const notBefore = m.fields['Not Before'] ? Date.parse(m.fields['Not Before']) : NaN;
    if (m.fields['Not Before'] && (!Number.isFinite(notBefore) || notBefore > now + CLOCK_SKEW_SEC * 1000))
      throw new ApiError(400, 'The message is not valid yet', 'web3_invalid_message');

    let address: string;
    if (chain === 'ethereum') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(m.address))
        throw new ApiError(400, 'Invalid Ethereum address', 'web3_invalid_message');
      if (!m.fields['Chain ID'] || !/^\d+$/.test(m.fields['Chain ID']))
        throw new ApiError(400, 'The message needs a Chain ID', 'web3_invalid_message');
      address = m.address.toLowerCase();
      if (recoverEthereumAddress(message, signature) !== address)
        throw new ApiError(400, 'The signature was not made by the message’s address', 'web3_invalid_signature');
    } else {
      let pub: Uint8Array;
      try {
        pub = base58Decode(m.address);
      } catch {
        pub = new Uint8Array();
      }
      if (pub.length !== 32) throw new ApiError(400, 'Invalid Solana address', 'web3_invalid_message');
      let ok = false;
      try {
        ok = ed25519.verify(solanaSignature(signature), Buffer.from(message, 'utf8'), pub);
      } catch (e) {
        if (e instanceof ApiError) throw e;
      }
      if (!ok) throw new ApiError(400, 'The signature was not made by the message’s address', 'web3_invalid_signature');
      address = m.address;
    }

    // Each signed message signs in once.
    const until = new Date(
      Number.isFinite(expires) ? Math.min(expires, issued + MAX_AGE_SEC * 1000) : issued + MAX_AGE_SEC * 1000,
    );
    const fresh = await db.query(
      `INSERT INTO auth.web3_used_messages (message_hash, expires_at) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING 1`,
      [sha256(message), until],
    );
    if (!fresh.rowCount) throw new ApiError(400, 'This signed message was already used', 'web3_message_reused');
    void db.query(`DELETE FROM auth.web3_used_messages WHERE expires_at < now() - interval '1 hour'`).catch(() => {});

    const c: pg.PoolClient = await db.pool.connect();
    let user;
    try {
      await c.query('BEGIN');
      user = await upsertExternalUser(ctx, c, 'web3', {
        id: `${chain}:${address}`,
        email: null,
        emailVerified: false,
        raw: {
          chain,
          address,
          ...(chain === 'ethereum' && { chain_id: Number(m.fields['Chain ID']) }),
          domain: m.domain,
          statement: m.statement,
        },
      });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    return ctx.auth.sessions.issue(db, user, { method: 'web3', req });
  });
}
