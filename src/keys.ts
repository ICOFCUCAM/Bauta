// Prints the project's API keys (derived from BAUTA_JWT_SECRET) and how to connect to it.
// In the Docker image: `docker compose exec bauta node dist/keys.js`; in a checkout: `npm run keys`.
import { Jwt } from './auth/jwt.js';

const env = process.env;
const secret = env.BAUTA_JWT_SECRET;
if (!secret) {
  console.error('Set BAUTA_JWT_SECRET first (openssl rand -base64 48).');
  process.exit(1);
}
const jwt = new Jwt(secret, 3600);
const anon = await jwt.anonKey;
const service = await jwt.serviceKey;
// These two lines stay first and unchanged: scripts read them.
console.log(`BAUTA_ANON_KEY=${anon}`);
console.log(`BAUTA_SERVICE_ROLE_KEY=${service}`);

/** A database URL with its password replaced by where to find it. */
function masked(url: string | undefined, where: string) {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.password) u.password = `<${where}>`;
    return decodeURI(u.toString());
  } catch {
    return undefined;
  }
}

const apiUrl = (env.API_EXTERNAL_URL ?? `http://localhost:${env.PORT ?? 8000}`).replace(/\/$/, '');
const pooler = env.DATABASE_POOLER_URL
  ? masked(env.DATABASE_POOLER_URL, 'password')
  : [
      env.POOLER_PORT ? `built in, transaction mode on port ${env.POOLER_PORT}` : '',
      env.POOLER_SESSION_PORT ? `session mode on port ${env.POOLER_SESSION_PORT}` : '',
    ]
      .filter(Boolean)
      .join(', ') || 'off (POOLER_PORT turns the built-in pooler on)';
const rows: [string, string | undefined][] = [
  ['Project URL', apiUrl],
  ['Studio', `${apiUrl}/studio/`],
  ['Anon key', 'BAUTA_ANON_KEY above: for browsers and apps (row level security applies)'],
  ['Service role key', 'BAUTA_SERVICE_ROLE_KEY above: secret, servers only (bypasses row level security)'],
  ['Database (owner)', masked(env.DATABASE_URL, 'BAUTA_DB_PASSWORD in .env')],
  ['Pooler', pooler],
];
if (/^(false|0|no|off)$/i.test(env.API_LEGACY_KEYS_ENABLED ?? ''))
  console.log(
    '\nLegacy keys are off (API_LEGACY_KEYS_ENABLED=false): the two keys above are refused. Use the publishable and\nsecret keys from Studio → API keys instead.',
  );
console.log('\nConnection details');
for (const [label, value] of rows) if (value) console.log(`  ${label.padEnd(18)}${value}`);
console.log(
  '\nThe database host above is the one inside Docker. Studio → Connect has the address apps reach from outside,\n' +
    'ready-made connection strings and newer publishable and secret keys (Studio → API keys).',
);
