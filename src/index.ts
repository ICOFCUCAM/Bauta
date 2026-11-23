import { loadConfig } from './config.js';
import { createServer } from './server.js';

const cfg = loadConfig();
const server = await createServer(cfg);

if (cfg.jwtSecretIsEphemeral) {
  server.app.log.warn('STOPALAVA_JWT_SECRET is not set: using a random secret. API keys will change on restart.');
}
server.app.log.info(`anon key:         ${await server.ctx.jwt.anonKey}`);
server.app.log.info(`service_role key: ${(await server.ctx.jwt.serviceKey).slice(0, 12)}… (run "npm run keys" to print it; keep it secret)`);

await server.app.listen({ port: cfg.port, host: cfg.host });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.app.log.info(`${sig} received, shutting down`);
    server.close().then(() => process.exit(0), () => process.exit(1));
  });
}
