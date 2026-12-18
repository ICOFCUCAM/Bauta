import { ConfigError, loadConfig } from './config.js';
import { createServer, VERSION } from './server.js';
import { RESTART_EXIT_CODE } from './admin/project.js';

// Operator commands: `node dist/index.js <command>` (design 04). Without one, the server starts.
const command = process.argv[2];
if (command && !command.startsWith('-')) {
  const { runServerCommand } = await import('./ops/commands.js');
  process.exit(await runServerCommand(command, process.argv.slice(3)));
}

let cfg;
try {
  cfg = loadConfig();
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    process.exit(78); // EX_CONFIG
  }
  throw e;
}

const server = await createServer(cfg);
const log = server.app.log;

if (cfg.legacyEnv.length) {
  log.warn(
    `Settings still use the old name (Stopalava): ${cfg.legacyEnv.join(', ')}. They keep working; rename them to BAUTA_*.`,
  );
}
if (cfg.jwtSecretIsEphemeral) {
  log.warn('BAUTA_JWT_SECRET is not set: using a random secret. API keys will change on restart.');
}
log.info(`anon key: ${await server.ctx.jwt.anonKey}`);
// From a checkout: npm run keys. In the Docker image (no sources, no tsx): node dist/keys.js.
log.info('service_role key: run "node dist/keys.js" (or "npm run keys" in a checkout) to print it (keep it secret)');

await server.app.listen({ port: cfg.port, host: cfg.host });
const pooled = await server.pooler.start();
if (server.pooler.enabled)
  log.info(`connection pooler: transaction ${pooled.transaction ?? 'off'}, session ${pooled.session ?? 'off'}`);
log.info(`Bauta ${VERSION} ready (${cfg.env})`);

const shutdownTimeoutMs = cfg.shutdownTimeoutSec * 1000;
let shuttingDown = false;
/** Drain connections, then exit with `code` (forced after SHUTDOWN_TIMEOUT). */
function shutdown(reason: string, code: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${reason}, draining connections`);
  // Force exit if draining hangs, so orchestrators never wait forever.
  setTimeout(() => {
    log.error('shutdown timed out, exiting');
    process.exit(1);
  }, shutdownTimeoutMs).unref();
  server.close().then(
    () => process.exit(code),
    (err) => {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    },
  );
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => shutdown(`${sig} received`, 0));
// Settings → General → Restart: the supervisor starts the server again after this exit code.
server.ctx.restart = () => shutdown('restart requested', RESTART_EXIT_CODE);

process.on('unhandledRejection', (err) => {
  log.error({ err }, 'unhandled promise rejection');
});
