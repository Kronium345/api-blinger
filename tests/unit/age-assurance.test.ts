import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createDiditProvider, parseDecision } from '../../src/integrations/didit/age-check.didit.js';
import {
  decideAgeAssurance,
  outcomeOfCheck,
  type AgeSignals,
} from '../../src/modules/age-assurance/age-assurance.rules.js';
import { AGE_ASSURANCE_PROD, testConfig } from '../helpers/test-app.js';

const base: AgeSignals = {
  declaredAge: 30,
  storeSignal: 'unknown',
  openUnderageReport: false,
  moderatorRequest: false,
  current: null,
  currentReason: null,
};
const risk = { mode: 'risk' as const, checkUnder: 25 };
const decide = (over: Partial<AgeSignals>, rules: Parameters<typeof decideAgeAssurance>[1] = risk) =>
  decideAgeAssurance({ ...base, ...over }, rules);

describe('age assurance rules (plan 22 table)', () => {
  it('25+ with no signals needs no check', () => {
    expect(decide({})).toEqual({ status: 'not_required', reason: null });
    expect(decide({ declaredAge: 25 })).toEqual({ status: 'not_required', reason: null });
    expect(decide({ storeSignal: 'adult' })).toEqual({ status: 'not_required', reason: null });
  });

  it('a declared age under AGE_CHECK_UNDER needs a check', () => {
    expect(decide({ declaredAge: 18 })).toEqual({ status: 'check_required', reason: 'age_band' });
    expect(decide({ declaredAge: 24 })).toEqual({ status: 'check_required', reason: 'age_band' });
    expect(decide({ declaredAge: 24 }, { mode: 'risk', checkUnder: 21 }).status).toBe('not_required');
  });

  it('no declared age yet (before onboarding) needs nothing', () => {
    expect(decide({ declaredAge: null }).status).toBe('not_required');
  });

  it('a store under-18 signal blocks, and the block stays', () => {
    expect(decide({ storeSignal: 'under18' })).toEqual({ status: 'blocked', reason: 'store_signal' });
    expect(decide({ current: 'blocked', currentReason: 'store_signal' }).status).toBe('blocked');
  });

  it('an open underage report or a moderator request needs a check', () => {
    expect(decide({ openUnderageReport: true })).toEqual({ status: 'check_required', reason: 'report' });
    expect(decide({ moderatorRequest: true })).toEqual({ status: 'check_required', reason: 'moderator' });
  });

  it('everyone mode checks every member who has not passed', () => {
    const everyone = { mode: 'everyone' as const, checkUnder: 25 };
    expect(decide({ declaredAge: 40 }, everyone)).toEqual({ status: 'check_required', reason: 'everyone' });
    expect(decide({ current: 'passed' }, everyone).status).toBe('passed');
  });

  it('never undoes a pass, an underage outcome, a check in progress or one waiting on a person', () => {
    expect(decide({ current: 'passed', declaredAge: 19, openUnderageReport: true }).status).toBe('passed');
    expect(decide({ current: 'underage' }).status).toBe('underage');
    expect(decide({ current: 'pending', storeSignal: 'under18' }).status).toBe('pending');
    expect(decide({ current: 'needs_review' }).status).toBe('needs_review');
  });

  it('a moderator can send a member who passed back to a check', () => {
    expect(decide({ current: 'passed', moderatorRequest: true }).status).toBe('check_required');
  });

  it('a required check stays required when the reason goes away', () => {
    expect(decide({ current: 'check_required', currentReason: 'report' })).toEqual({
      status: 'check_required',
      reason: 'report',
    });
  });
});

describe('check outcomes', () => {
  const o = (providerStatus: string, documentAge: number | null, sameBirthDate = true) =>
    outcomeOfCheck({ providerStatus, documentAge, sameBirthDate });

  it('an approved adult ID with the declared birthday passes', () => {
    expect(o('Approved', 21)).toEqual({ status: 'passed', deleteSession: true });
  });
  it('a different birthday goes to a person and keeps the session for them', () => {
    expect(o('Approved', 21, false)).toEqual({ status: 'needs_review', deleteSession: false });
    expect(o('Approved', null)).toEqual({ status: 'needs_review', deleteSession: false });
  });
  it('an under-18 ID is final', () => {
    expect(o('Approved', 17)).toEqual({ status: 'underage', deleteSession: true });
    expect(o('Declined', 16)).toEqual({ status: 'underage', deleteSession: true });
  });
  it('declined, abandoned or expired checks can be tried again', () => {
    for (const s of ['Declined', 'Abandoned', 'Expired', 'Kyc Expired'])
      expect(o(s, null)).toEqual({ status: 'check_required', deleteSession: true });
  });
  it('unfinished checks change nothing', () => {
    for (const s of ['Not Started', 'In Progress', 'In Review', 'Resubmitted'])
      expect(o(s, 30)).toEqual({ status: null, deleteSession: false });
  });
});

describe('Didit adapter', () => {
  const secret = 'whsec-test-secret';
  const didit = createDiditProvider({ apiKey: 'k', webhookSecret: secret, workflowId: 'w' });
  const now = new Date('2026-12-11T12:00:00Z');
  const ts = String(Math.floor(now.getTime() / 1000));
  const body = Buffer.from(
    JSON.stringify({ session_id: 's-1', status: 'Approved', decision: { forged: true } }),
  );
  const sign = (raw: Buffer, key = secret) => createHmac('sha256', key).update(raw).digest('hex');
  const headers = (h: Record<string, string>) => (name: string) => h[name.toLowerCase()];

  it('accepts a fresh, correctly signed webhook and returns only the session id', () => {
    expect(didit.verifyWebhook(body, headers({ 'x-signature': sign(body), 'x-timestamp': ts }), now)).toEqual(
      {
        sessionId: 's-1',
      },
    );
  });
  it('accepts the previous secret during a rotation', () => {
    const h = headers({
      'x-signature': 'ab'.repeat(32),
      'x-signature-previous': sign(body),
      'x-timestamp': ts,
    });
    expect(didit.verifyWebhook(body, h, now)).toEqual({ sessionId: 's-1' });
  });
  it('refuses a wrong signature, a changed body or a stale timestamp', () => {
    expect(
      didit.verifyWebhook(body, headers({ 'x-signature': sign(body, 'other'), 'x-timestamp': ts }), now),
    ).toBeNull();
    const changed = Buffer.from(body.toString().replace('s-1', 's-2'));
    expect(
      didit.verifyWebhook(changed, headers({ 'x-signature': sign(body), 'x-timestamp': ts }), now),
    ).toBeNull();
    const old = String(Number(ts) - 301);
    expect(
      didit.verifyWebhook(body, headers({ 'x-signature': sign(body), 'x-timestamp': old }), now),
    ).toBeNull();
    expect(didit.verifyWebhook(body, headers({ 'x-timestamp': ts }), now)).toBeNull();
  });

  it('reads only the status and the ID date of birth', () => {
    expect(
      parseDecision({
        status: 'Approved',
        id_verifications: [
          { status: 'Approved', date_of_birth: '2003-02-01', first_name: 'X', document_number: '1' },
        ],
      }),
    ).toEqual({ status: 'Approved', documentBirthDate: '2003-02-01' });
    expect(parseDecision({ status: 'In Progress', id_verifications: null })).toEqual({
      status: 'In Progress',
      documentBirthDate: null,
    });
    expect(() => parseDecision({})).toThrow();
  });

  it('sends only the workflow and the opaque reference when creating a session', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const provider = createDiditProvider({
      apiKey: 'key-1',
      webhookSecret: secret,
      workflowId: 'wf-1',
      fetchImpl: (url, init) => {
        calls.push({ url: url as string, init: init ?? {} });
        return Promise.resolve(
          new Response(JSON.stringify({ session_id: 's-9', session_token: 'tok', url: 'https://x' }), {
            status: 201,
          }),
        );
      },
    });
    await expect(provider.createSession({ ref: 'ref-1' })).resolves.toEqual({
      sessionId: 's-9',
      sessionToken: 'tok',
    });
    expect(calls[0]?.url).toBe('https://verification.didit.me/v3/session/');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      workflow_id: 'wf-1',
      vendor_data: 'ref-1',
      language: 'en',
    });
    expect((calls[0]?.init.headers as Record<string, string>)['x-api-key']).toBe('key-1');
  });

  it('keeps Didit’s reason when it refuses a session', async () => {
    const refusing = (body: unknown) =>
      createDiditProvider({
        apiKey: 'key-1',
        webhookSecret: secret,
        workflowId: 'wf-1',
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify(body), { status: 400 })),
      });
    await expect(
      refusing({ workflow_id: ['Invalid workflow_id.'] }).createSession({ ref: 'ref-1' }),
    ).rejects.toThrow('Didit refused the session (400: workflow_id: Invalid workflow_id.)');
    await expect(
      refusing({ detail: 'You don’t have enough credits.' }).createSession({ ref: 'ref-1' }),
    ).rejects.toThrow('(400: detail: You don’t have enough credits.)');
  });
});

describe('age assurance config', () => {
  it('is off in tests and development unless set', () => {
    expect(testConfig().ageAssurance.mode).toBe('off');
    expect(testConfig({ AGE_ASSURANCE_MODE: 'risk' }).ageAssurance.mode).toBe('risk');
  });
  it('production defaults to risk, refuses off and needs Didit and a budget', () => {
    const prod = {
      NODE_ENV: 'production',
      ACCESS_TOKEN_SECRET: 'a'.repeat(40),
      REFRESH_TOKEN_PEPPER: 'b'.repeat(40),
      MODERATION_HASH_SECRET: 'c'.repeat(40),
      PHOTO_URL_SECRET: 'd'.repeat(40),
    };
    expect(() => testConfig(prod)).toThrow(/DIDIT_API_KEY/);
    expect(() => testConfig({ ...prod, ...AGE_ASSURANCE_PROD, AGE_ASSURANCE_MODE: 'off' })).toThrow(
      /AGE_ASSURANCE_MODE/,
    );
    expect(() => testConfig({ ...prod, ...AGE_ASSURANCE_PROD, AGE_CHECK_MONTHLY_BUDGET: '0' })).toThrow(
      /AGE_CHECK_MONTHLY_BUDGET/,
    );
  });
  it('needs all three Didit values together', () => {
    expect(() => testConfig({ DIDIT_API_KEY: 'k' })).toThrow(/DIDIT_WORKFLOW_ID/);
  });
});
