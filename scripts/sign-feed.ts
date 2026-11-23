// Sign a Sentinel rule feed so Stopalava instances will trust it.
//
//   npx tsx scripts/sign-feed.ts keygen                 -> writes feed-private.pem / feed-public.pem
//   npx tsx scripts/sign-feed.ts sign rules.json out.json feed-private.pem
//
// rules.json: { "version": "2026.12.01", "rules": [ ...same shape as rules/core.json... ] }
// Host out.json over HTTPS and point SENTINEL_RULE_FEED_URL at it.
import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { validateRule } from '../src/sentinel/rules.js';

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'keygen') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  writeFileSync('feed-private.pem', privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync('feed-public.pem', publicKey.export({ type: 'spki', format: 'pem' }));
  console.log('Wrote feed-private.pem (keep secret) and feed-public.pem (set as SENTINEL_RULE_FEED_PUBLIC_KEY).');
} else if (cmd === 'sign' && args.length === 3) {
  const [input, output, keyFile] = args;
  const feed = JSON.parse(readFileSync(input, 'utf8'));
  if (typeof feed.version !== 'string') throw new Error('feed needs a string "version"');
  feed.rules.forEach(validateRule); // refuse to sign anything instances would reject
  const payload = JSON.stringify(feed);
  const signature = sign(null, Buffer.from(payload), createPrivateKey(readFileSync(keyFile))).toString('base64');
  writeFileSync(output, JSON.stringify({ payload, signature }));
  console.log(`Signed ${feed.rules.length} rules (version ${feed.version}) -> ${output}`);
} else {
  console.error('usage: sign-feed.ts keygen | sign <rules.json> <out.json> <private.pem>');
  process.exit(1);
}
