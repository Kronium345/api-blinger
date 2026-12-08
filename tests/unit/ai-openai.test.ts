import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createOpenAiProvider, strictJsonSchema } from '../../src/integrations/openai/ai.openai.js';
import { costMicros, secondsToNextMonth, spendMonth } from '../../src/modules/ai/ai-budget.js';
import { aiOutputSchemas } from '../../src/modules/ai/ai.service.js';

/** FICTIONAL key and text. A fake fetch stands in for OpenAI: nothing leaves the machine. */
const FAKE_KEY = 'sk-FICTIONAL-test-key';

interface Seen {
  url: string;
  body: Record<string, unknown>;
  auth: string | null;
}

function fakeOpenAi(reply: (url: string) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const fetchFn = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    seen.push({
      url,
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
      auth: headers.get('authorization'),
    });
    const { status, body } = reply(url);
    return Promise.resolve(
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    );
  };
  return { seen, fetch: fetchFn };
}

const completed = (output: unknown, status = 'completed') => ({
  id: 'resp_fictional',
  object: 'response',
  status,
  model: 'gpt-6-luna-2026-11-01',
  output: [
    {
      type: 'message',
      id: 'msg_fictional',
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text: typeof output === 'string' ? output : JSON.stringify(output),
          annotations: [],
        },
      ],
    },
  ],
  usage: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
});

const suggestions = { suggestions: ['Fictional opener one?', 'Fictional opener two?'] };
const request = {
  feature: 'conversation-coach' as const,
  instructions: 'Suggest openers.',
  input: '{"context":"We both like baking."}',
  outputSchema: aiOutputSchemas['conversation-coach'],
  maxOutputTokens: 350,
};

describe('strictJsonSchema', () => {
  it('closes every object, requires every property and drops length limits', () => {
    const schema = strictJsonSchema(aiOutputSchemas['profile-coach']);
    expect(schema).not.toHaveProperty('$schema');
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['options'] });
    const item = (schema.properties as { options: { items: Record<string, unknown>; minItems: number } })
      .options;
    expect(item.minItems).toBe(2);
    expect(item.items).toMatchObject({ additionalProperties: false, required: ['text', 'explanation'] });
    expect(JSON.stringify(schema)).not.toMatch(/minLength|maxLength/);
  });

  it('requires optional properties too (strict mode)', () => {
    const schema = strictJsonSchema(z.object({ a: z.string(), b: z.string().optional() }));
    expect(schema.required).toEqual(['a', 'b']);
  });
});

describe('OpenAI provider', () => {
  it('sends store:false, a strict schema and the text as a separate user message, and returns usage', async () => {
    const api = fakeOpenAi(() => ({ status: 200, body: completed(suggestions) }));
    const ai = createOpenAiProvider({ apiKey: FAKE_KEY, model: 'gpt-6-luna', fetch: api.fetch });
    const result = await ai.generate(request);
    expect(result.output).toEqual(suggestions);
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 80, model: 'gpt-6-luna-2026-11-01' });

    const [call] = api.seen;
    expect(call!.url).toMatch(/\/responses$/);
    expect(call!.auth).toBe(`Bearer ${FAKE_KEY}`);
    expect(call!.body).toMatchObject({
      model: 'gpt-6-luna',
      store: false,
      instructions: 'Suggest openers.',
      input: [{ role: 'user', content: request.input }],
      max_output_tokens: 350,
      text: { format: { type: 'json_schema', name: 'conversation_coach', strict: true } },
    });
    expect(call!.body).not.toHaveProperty('tools');
    expect(call!.body).not.toHaveProperty('previous_response_id');
  });

  it('refuses output that is not JSON, fails the schema or is incomplete', async () => {
    for (const body of [
      completed('not json'),
      completed({ suggestions: ['only one'] }),
      completed(suggestions, 'incomplete'),
    ]) {
      const api = fakeOpenAi(() => ({ status: 200, body }));
      const ai = createOpenAiProvider({ apiKey: FAKE_KEY, model: 'gpt-6-luna', fetch: api.fetch });
      await expect(ai.generate(request)).rejects.toMatchObject({
        kind: 'invalid_response',
        retryable: false,
      });
    }
  });

  it('maps errors to generic provider errors without the response body or key', async () => {
    const cases: [number, unknown, object][] = [
      [
        429,
        { error: { message: 'secret detail', type: 'insufficient_quota', code: 'insufficient_quota' } },
        { kind: 'rejected', message: 'AI account has no credit (insufficient_quota)' },
      ],
      [
        429,
        { error: { message: 'secret detail', type: 'requests', code: 'rate_limit_exceeded' } },
        { kind: 'unavailable', retryable: true },
      ],
      [500, { error: { message: 'secret detail' } }, { kind: 'unavailable' }],
      [
        400,
        { error: { message: 'secret detail', code: 'invalid_json_schema' } },
        { kind: 'rejected', retryable: false },
      ],
    ];
    for (const [status, body, expected] of cases) {
      const api = fakeOpenAi(() => ({ status, body }));
      const ai = createOpenAiProvider({ apiKey: FAKE_KEY, model: 'gpt-6-luna', fetch: api.fetch });
      const error = (await ai.generate(request).catch((e: unknown) => e)) as Error;
      expect(error).toMatchObject(expected);
      expect(error.message).not.toContain('secret detail');
      expect(error.message).not.toContain(FAKE_KEY);
    }
  });

  it('moderates with omni-moderation-latest and returns only flagged category names', async () => {
    const api = fakeOpenAi(() => ({
      status: 200,
      body: {
        id: 'modr_fictional',
        model: 'omni-moderation-latest',
        results: [
          {
            flagged: true,
            categories: { harassment: false, 'self-harm': true, 'self-harm/intent': true, violence: false },
            category_scores: {},
            category_applied_input_types: {},
          },
        ],
      },
    }));
    const ai = createOpenAiProvider({ apiKey: FAKE_KEY, model: 'gpt-6-luna', fetch: api.fetch });
    await expect(ai.moderate('Fictional text')).resolves.toEqual({
      flagged: true,
      categories: ['self-harm', 'self-harm/intent'],
    });
    expect(api.seen[0]!.url).toMatch(/\/moderations$/);
    expect(api.seen[0]!.body).toEqual({ model: 'omni-moderation-latest', input: 'Fictional text' });
  });
});

describe('AI budget maths', () => {
  it('prices tokens in millionths of a dollar, rounding up', () => {
    expect(costMicros({ inputTokens: 1_000_000, outputTokens: 0 }, { inputPerM: 0.1, outputPerM: 0.5 })).toBe(
      100_000,
    );
    expect(costMicros({ inputTokens: 600, outputTokens: 350 }, { inputPerM: 0.1, outputPerM: 0.5 })).toBe(
      235,
    );
    expect(costMicros({ inputTokens: 1, outputTokens: 0 }, { inputPerM: 0.1, outputPerM: 0.5 })).toBe(1);
    expect(costMicros({ inputTokens: 0, outputTokens: 0 }, { inputPerM: 0.1, outputPerM: 0.5 })).toBe(0);
  });

  it('uses UTC calendar months', () => {
    expect(spendMonth(new Date('2026-12-31T23:59:59.999Z'))).toBe('2026-12');
    expect(spendMonth(new Date('2027-01-01T00:00:00.000Z'))).toBe('2027-01');
    expect(secondsToNextMonth(new Date('2026-12-31T23:59:00.000Z'))).toBe(60);
    expect(secondsToNextMonth(new Date('2026-02-01T00:00:00.000Z'))).toBe(28 * 24 * 3600);
  });
});
