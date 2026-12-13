import { randomUUID } from 'node:crypto';
import type { AgeCheckDecision, AgeCheckProvider } from './age-check.provider.js';

/**
 * In-memory age-check provider for development and tests (no network, no cost). Like Didit, an unfinished
 * session is reused for the same `ref`. Tests script outcomes with `decide`; webhooks are trusted when they
 * carry the header `x-mock-signature: ok`.
 */
export interface MockAgeCheckProvider extends AgeCheckProvider {
  decide(sessionId: string, decision: AgeCheckDecision): void;
  /** Sessions the provider still holds (deleted ones are gone). */
  sessions(): string[];
  created: number;
}

export function createMockAgeCheckProvider(): MockAgeCheckProvider {
  const byId = new Map<string, { ref: string; decision: AgeCheckDecision }>();
  const finished = (status: string) => !['Not Started', 'In Progress'].includes(status);
  const provider: MockAgeCheckProvider = {
    name: 'mock',
    created: 0,
    createSession({ ref }) {
      for (const [sessionId, s] of byId)
        if (s.ref === ref && !finished(s.decision.status))
          return Promise.resolve({ sessionId, sessionToken: `mock-token-${sessionId}` });
      const sessionId = randomUUID();
      byId.set(sessionId, { ref, decision: { status: 'Not Started', documentBirthDate: null } });
      provider.created += 1;
      return Promise.resolve({ sessionId, sessionToken: `mock-token-${sessionId}` });
    },
    getDecision(sessionId) {
      return Promise.resolve(byId.get(sessionId)?.decision ?? null);
    },
    deleteSession(sessionId) {
      byId.delete(sessionId);
      return Promise.resolve();
    },
    verifyWebhook(rawBody, header) {
      if (header('x-mock-signature') !== 'ok') return null;
      try {
        const body = JSON.parse(rawBody.toString('utf8')) as { session_id?: unknown };
        return typeof body.session_id === 'string' ? { sessionId: body.session_id } : null;
      } catch {
        return null;
      }
    },
    decide(sessionId, decision) {
      const s = byId.get(sessionId);
      if (s) s.decision = decision;
    },
    sessions: () => [...byId.keys()],
  };
  return provider;
}
