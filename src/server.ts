import type { Server } from 'node:http';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config/index.js';
import { createProviders, createServices, type RuntimeState } from './container.js';
import { createDatabase, describeMongoUri, redactUri } from './database/mongo.js';
import { systemClock } from './lib/clock.js';
import { createLogger } from './lib/logger.js';

/** Process the entrypoint: validate config, connect MongoDB, listen, and shut down gracefully. */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger({
    level: config.logLevel,
    pretty: config.env === 'development' && process.stdout.isTTY,
    base: { env: config.env },
  });
  const runtime: RuntimeState = { shuttingDown: false };
  const database = createDatabase(config.mongo, logger);

  try {
    await database.connect();
  } catch (error) {
    const target = describeMongoUri(config.mongo.uri);
    const localOnly = target.hosts.some((host) =>
      /^(localhost|127\.0\.0\.1|\[::1\]|mongo)(:\d+)?$/i.test(host),
    );
    logger.fatal(
      {
        errName: (error as Error).name,
        errMessage: redactUri((error as Error).message).slice(0, 300),
        target,
        hint: localOnly
          ? 'MONGODB_URI points at a local-only host; on a cloud host set it to a reachable cluster (e.g. Atlas)'
          : 'Check the host is reachable from this machine, the database user and password, and any IP access list',
      },
      'Could not connect to MongoDB at startup',
    );
    process.exit(1);
  }

  const providers = createProviders(config, systemClock);
  const services = createServices({
    config,
    connection: database.connection,
    providers,
    clock: systemClock,
    logger,
  });
  // Records when match expiry first ran on this database (plan 13: rollout grace, no env var needed).
  await services.expiry.start();
  const app = createApp({ config, logger, clock: systemClock, database, providers, services, runtime });
  // Durable background jobs (webhook reconciliation, account deletion, quota lease recovery).
  services.worker.start();

  const server: Server = app.listen(config.port, config.host, () => {
    logger.info({ host: config.host, port: config.port }, 'api-blinger listening');
  });
  server.requestTimeout = config.http.requestTimeoutMs;
  server.headersTimeout = Math.min(config.http.requestTimeoutMs, 60_000);
  server.keepAliveTimeout = 5_000;

  const shutdown = async (reason: string, exitCode = 0) => {
    if (runtime.shuttingDown) return;
    runtime.shuttingDown = true; // readiness now reports 503 so load balancers drain traffic
    logger.info({ reason }, 'Shutting down');

    const force = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, config.http.shutdownTimeoutMs);
    force.unref();

    try {
      await services.worker.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeIdleConnections();
      });
      await database.disconnect();
      logger.info('Shutdown complete');
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
      exitCode = 1;
    }
    process.exit(exitCode);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (error) => {
    logger.fatal({ err: error }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}

void main();
