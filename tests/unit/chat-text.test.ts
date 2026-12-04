import { describe, expect, it } from 'vitest';
import { isPollRequest } from '../../src/modules/matches/matches.routes.js';
import { isAcceptableChatText, isAcceptableText } from '../../src/modules/profiles/text-guards.js';

describe('chat text checks', () => {
  it('refuses links in chat', () => {
    for (const text of ['see https://example.test', 'www.something.net', 'go to scam.io now']) {
      expect(isAcceptableChatText(text)).toBe(false);
    }
  });

  it('allows contact details in chat, unlike profile text', () => {
    for (const text of ['My number is 07700 900123', 'I’m @sam.cooks on there']) {
      expect(isAcceptableChatText(text)).toBe(true);
      expect(isAcceptableText(text)).toBe(false);
    }
  });

  it('allows ordinary messages', () => {
    expect(isAcceptableChatText('Ha, I love that. What are you up to this weekend?')).toBe(true);
  });
});

describe('chat polling routes', () => {
  const req = (method: string, path: string) => ({ method, path }) as Parameters<typeof isPollRequest>[0];
  it('are limited per member, not by the shared IP limiter', () => {
    expect(isPollRequest(req('GET', '/matches'))).toBe(true);
    expect(isPollRequest(req('GET', '/matches/unread-count'))).toBe(true);
    expect(isPollRequest(req('GET', '/matches/abc-123/messages'))).toBe(true);
  });
  it('everything else stays on the IP limiter', () => {
    expect(isPollRequest(req('POST', '/matches/abc-123/messages'))).toBe(false);
    expect(isPollRequest(req('GET', '/matches/abc-123'))).toBe(false);
    expect(isPollRequest(req('GET', '/discovery'))).toBe(false);
  });
});
