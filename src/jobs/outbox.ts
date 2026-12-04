import { mongo, trusted, type ClientSession } from 'mongoose';
import type { Models } from '../database/models.js';
import type { Clock } from '../lib/clock.js';
import type { Logger } from '../lib/logger.js';

export interface OutboxJob {
  key: string;
  type: string;
  payload: Record<string, unknown>;
}

/** Insert a job (inside the caller's transaction). A duplicate key means it is already queued: no-op. */
export async function enqueue(
  models: Models,
  job: OutboxJob,
  now: Date,
  session?: ClientSession,
): Promise<void> {
  try {
    await models.Outbox.create([{ ...job, status: 'pending', attempts: 0, availableAt: now }], { session });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
}

export function isDuplicateKey(error: unknown): boolean {
  return error instanceof mongo.MongoServerError && error.code === 11000;
}

export type JobHandler = (payload: Record<string, unknown>) => Promise<void>;

export interface OutboxWorkerOptions {
  models: Models;
  clock: Clock;
  logger: Logger;
  handlers: Record<string, JobHandler>;
  /** Extra periodic maintenance (e.g. releasing expired quota leases). */
  onTick?: () => Promise<void>;
  leaseMs?: number;
  maxAttempts?: number;
  pollMs?: number;
}

/**
 * Single-process outbox worker. Claims jobs with an atomic lease, so it is also safe if more than one
 * instance runs later. Failed jobs retry with exponential backoff, then move to `dead` (alert + replay
 * with `npm run outbox:replay`).
 */
export function createOutboxWorker(options: OutboxWorkerOptions) {
  const { models, clock, handlers } = options;
  const log = options.logger.child({ component: 'outbox' });
  const leaseMs = options.leaseMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 8;
  const pollMs = options.pollMs ?? 2_000;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = true;

  async function claim() {
    const now = clock.now();
    return models.Outbox.findOneAndUpdate(
      {
        $or: [
          { status: 'pending', availableAt: trusted({ $lte: now }) },
          { status: 'processing', leaseUntil: trusted({ $lt: now }) },
        ],
      },
      {
        $set: { status: 'processing', leaseUntil: new Date(now.getTime() + leaseMs) },
        $inc: { attempts: 1 },
      },
      { sort: { availableAt: 1 }, returnDocument: 'after' },
    ).lean();
  }

  /** Process at most one job. Returns false when there was nothing to do. */
  async function runOnce(): Promise<boolean> {
    const job = await claim();
    if (!job) return false;
    const handler = handlers[job.type];
    try {
      if (!handler) throw new Error(`no handler for job type ${job.type}`);
      await handler(job.payload as Record<string, unknown>);
      await models.Outbox.updateOne(
        { _id: job._id },
        { $set: { status: 'done' }, $unset: { leaseUntil: 1, lastError: 1 } },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
      const dead = job.attempts >= maxAttempts;
      const delay = Math.min(2 ** job.attempts * 5_000, 30 * 60_000);
      await models.Outbox.updateOne(
        { _id: job._id },
        {
          $set: {
            status: dead ? 'dead' : 'pending',
            availableAt: new Date(clock.now().getTime() + delay),
            lastError: message,
          },
          $unset: { leaseUntil: 1 },
        },
      );
      if (dead)
        log.error({ jobType: job.type, jobKey: job.key, attempts: job.attempts }, 'Outbox job dead-lettered');
      else log.warn({ jobType: job.type, attempts: job.attempts }, 'Outbox job failed; will retry');
    }
    return true;
  }

  /** Drain everything currently due (tests and scripts). */
  async function drain(limit = 100): Promise<number> {
    let processed = 0;
    while (processed < limit && (await runOnce())) processed += 1;
    return processed;
  }

  async function tick() {
    try {
      await options.onTick?.();
      while (!stopped && (await runOnce())) {
        // keep draining while work is available
      }
    } catch (error) {
      log.error({ err: error }, 'Outbox tick failed');
    }
  }

  return {
    runOnce,
    drain,
    start() {
      if (!stopped) return;
      stopped = false;
      const loop = () => {
        running = tick().finally(() => {
          if (!stopped) timer = setTimeout(loop, pollMs);
        });
      };
      loop();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

export type OutboxWorker = ReturnType<typeof createOutboxWorker>;
