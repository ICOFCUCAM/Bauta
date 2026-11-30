// Write TypeScript types for your Bauta schema.
//
//   BAUTA_URL=http://localhost:8000 BAUTA_SERVICE_ROLE_KEY=... npm run gen:types -- src/database.types.ts
import { writeFileSync } from 'node:fs';

const url = process.env.BAUTA_URL ?? 'http://localhost:8000';
const key = process.env.BAUTA_SERVICE_ROLE_KEY;
const out = process.argv[2];
if (!key) {
  console.error('Set BAUTA_SERVICE_ROLE_KEY (see `npm run keys`).');
  process.exit(1);
}
const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/_types`, { headers: { apikey: key } });
if (!res.ok) {
  console.error(`Failed: HTTP ${res.status} ${await res.text()}`);
  process.exit(1);
}
const types = await res.text();
if (out) {
  writeFileSync(out, types);
  console.log(`Wrote ${out}`);
} else {
  process.stdout.write(types);
}
