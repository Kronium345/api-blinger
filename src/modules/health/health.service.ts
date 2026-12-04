import type { RuntimeState } from '../../container.js';
import type { DatabaseHealth } from '../../database/mongo.js';

export type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  ready: boolean;
  checks: { database: CheckStatus };
}

/**
 * Liveness is cheap and dependency-free (the process can serve HTTP).
 * Readiness checks essential dependencies only; optional ones (AI, push) never fail readiness.
 */
export function createHealthService(deps: { database: DatabaseHealth; runtime: RuntimeState }) {
  return {
    async readiness(): Promise<ReadinessReport> {
      if (deps.runtime.shuttingDown) return { ready: false, checks: { database: 'down' } };
      const database: CheckStatus = (await deps.database.ping(2_000)) ? 'up' : 'down';
      return { ready: database === 'up', checks: { database } };
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;
