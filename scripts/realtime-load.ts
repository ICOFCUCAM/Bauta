/**
 * Realtime load test: npm run bench:realtime -- --url http://localhost:8000 --key <anon key>
 *   [--connections 1000] [--messages 50] [--interval 50]
 * See docs/api.md (Realtime → Load testing). Run it only against servers you operate.
 */
import { parseArgs } from 'node:util';
import { runLoad } from '../src/realtime/load.js';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.STOPALAVA_URL ?? 'http://localhost:8000' },
    key: { type: 'string', default: process.env.STOPALAVA_ANON_KEY },
    connections: { type: 'string', default: '1000' },
    messages: { type: 'string', default: '50' },
    interval: { type: 'string', default: '50' },
  },
});
if (!values.key) {
  console.error('Pass --key with the anon key (or set STOPALAVA_ANON_KEY).');
  process.exit(2);
}
const result = await runLoad({
  url: values.url!,
  key: values.key,
  connections: Number(values.connections),
  messages: Number(values.messages),
  intervalMs: Number(values.interval),
});
console.log(JSON.stringify(result, null, 2));
if (result.refused) console.error(`${result.refused} connections were refused by a quota (REALTIME_MAX_CONNECTIONS*).`);
process.exit(result.delivery_rate < 100 ? 1 : 0);
