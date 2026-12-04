import mongoose, { type Connection } from 'mongoose';
import type { Logger } from '../lib/logger.js';
import { withTimeout } from '../lib/with-timeout.js';

// Global hardening: unknown query fields are dropped and `$`-operators in filters built from
// untrusted input are neutralised (wrapped in $eq). Routes still validate input with Zod allowlists.
mongoose.set('strictQuery', true);
mongoose.set('sanitizeFilter', true);
// Fail fast instead of queueing operations forever while disconnected.
mongoose.set('bufferCommands', false);

export interface DatabaseOptions {
  uri: string;
  serverSelectionTimeoutMs: number;
  autoIndex: boolean;
  appName?: string;
}

/** What the HTTP layer needs from the database. Narrow on purpose so tests can fake it. */
export interface DatabaseHealth {
  ping(timeoutMs?: number): Promise<boolean>;
}

export interface Database extends DatabaseHealth {
  /** The dedicated Mongoose connection. Register models on it, not on the global mongoose. */
  readonly connection: Connection;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
}

/**
 * Owns one Mongoose connection. Uses `createConnection` (not the global default) so tests can open
 * isolated connections and the app can be constructed more than once in a process.
 * The connection string is never logged: it may contain credentials.
 */
export function createDatabase(options: DatabaseOptions, logger: Logger): Database {
  const log = logger.child({ component: 'mongo' });
  const connection = mongoose.createConnection();

  connection.on('connected', () => {
    log.info({ db: connection.name }, 'MongoDB connected');
  });
  connection.on('disconnected', () => {
    log.warn('MongoDB disconnected');
  });
  connection.on('reconnected', () => {
    log.info('MongoDB reconnected');
  });
  connection.on('error', (error: Error) => {
    log.error({ errName: error.name, errMessage: redactUri(error.message) }, 'MongoDB connection error');
  });

  return {
    connection,

    async connect() {
      await connection.openUri(options.uri, {
        serverSelectionTimeoutMS: options.serverSelectionTimeoutMs,
        autoIndex: options.autoIndex,
        autoCreate: options.autoIndex,
        appName: options.appName ?? 'api-blinger',
        maxPoolSize: 20,
        retryWrites: true,
      });
    },

    async disconnect() {
      if (connection.readyState !== mongoose.ConnectionStates.disconnected) {
        await connection.close();
      }
    },

    isConnected() {
      return connection.readyState === mongoose.ConnectionStates.connected;
    },

    async ping(timeoutMs = 2_000) {
      const db = connection.db;
      if (!db || connection.readyState !== mongoose.ConnectionStates.connected) return false;
      try {
        const result = await withTimeout(db.command({ ping: 1 }), timeoutMs, 'mongo ping');
        return result.ok === 1;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Safe description of where a URI points: scheme, hosts and database, never credentials or options.
 * Used in startup diagnostics so a bad MONGODB_URI (e.g. localhost on a cloud host) is obvious.
 */
export function describeMongoUri(uri: string): {
  scheme: string;
  hosts: string[];
  database: string | undefined;
} {
  const match = /^(mongodb(?:\+srv)?):\/\/(?:[^@/]*@)?([^/?]*)(?:\/([^?]*))?/i.exec(uri);
  if (!match) return { scheme: 'unknown', hosts: [], database: undefined };
  return {
    scheme: match[1] ?? 'unknown',
    hosts: (match[2] ?? '').split(',').filter(Boolean),
    database: match[3] || undefined,
  };
}

/** Strip credentials from any mongodb:// URI that appears inside an error message. */
export function redactUri(text: string): string {
  return text.replace(/(mongodb(?:\+srv)?:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
}
