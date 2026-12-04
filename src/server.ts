import type { Server } from 'node:http';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config/index.js';
import { createProviders, type RuntimeState } from './container.js';
import { createDatabase } from './database/mongo.js';
import { systemClock } from './lib/clock.js';
import { createLogger } from './lib/logger.js';

/** Process entrypoint: validate config, connect MongoDB, listen, and shut down gracefully. */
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
    logger.fatal({ errName: (error as Error).name }, 'Could not connect to MongoDB at startup');
    process.exit(1);
  }

  const app = createApp({
    config,
    logger,
    clock: systemClock,
    database,
    providers: createProviders(config, systemClock),
    runtime,
  });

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
