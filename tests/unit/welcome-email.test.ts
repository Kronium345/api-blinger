import { describe, expect, it } from 'vitest';
import { buildWelcomeEmail, safeLogoUrl, WELCOME_PREVIEW } from '../../src/modules/welcome/welcome-email.js';
import { publicHttpsOrigin } from '../../src/modules/welcome/welcome.service.js';
import { testConfig } from '../helpers/test-app.js';

describe('welcome email template (plan 19)', () => {
  it('greets by first name, escaped, in both copies', () => {
    const email = buildWelcomeEmail({ firstName: '<b>Ada</b> & co' });
    expect(email.html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt; &amp; co,');
    expect(email.html).not.toContain('<b>Ada</b>');
    expect(email.text).toContain('Hi <b>Ada</b> & co,');
    expect(buildWelcomeEmail({ firstName: '  ' }).text).toContain('Hi there,');
  });

  it('is discreet: the subject and preview never say dating', () => {
    const email = buildWelcomeEmail({ firstName: 'Ada' });
    expect(email.subject).toBe('Welcome to Blinger');
    expect(`${email.subject} ${WELCOME_PREVIEW}`.toLowerCase()).not.toMatch(/dat(e|ing)/);
  });

  it('uses only an https logo URL, otherwise a text header', () => {
    const logo = 'https://blinger.expo.app/email/welcome-header.png';
    expect(buildWelcomeEmail({ firstName: 'Ada', logoUrl: logo }).html).toContain(`src="${logo}"`);
    const plain = buildWelcomeEmail({ firstName: 'Ada' }).html;
    expect(plain).not.toContain('<img');
    expect(safeLogoUrl('http://blinger.expo.app/x.png')).toBeNull();
    expect(safeLogoUrl('https://x.test/a.png" onerror="x')).toBeNull();
  });

  it('covers the same points in the plain-text copy', () => {
    const { text, html } = buildWelcomeEmail({ firstName: 'Ada' });
    for (const point of ['Common Ground', 'Break the Ice', 'You’re in control', 'Your privacy']) {
      expect(text).toContain(point);
      expect(html).toContain(point);
    }
    expect(text).toContain('https://blinger.expo.app/support');
    // Plan 20: the button opens the app through the app-link path.
    expect(html).toContain('href="https://blinger.expo.app/open"');
    expect(text).toContain('Open Blinger: https://blinger.expo.app/open');
  });
});

describe('welcome email delivery settings', () => {
  it('only treats a public https API URL as reachable by QStash', () => {
    expect(publicHttpsOrigin('https://api-blinger.onrender.com/')).toBe('https://api-blinger.onrender.com');
    expect(publicHttpsOrigin('http://api-blinger.onrender.com')).toBeNull();
    expect(publicHttpsOrigin('https://localhost:5000')).toBeNull();
    expect(publicHttpsOrigin('https://192.168.1.20')).toBeNull();
    expect(publicHttpsOrigin(undefined)).toBeNull();
  });

  it('reads the QStash keys and refuses half a key pair or a non-https logo', () => {
    const config = testConfig({
      QSTASH_TOKEN: 'fictional',
      QSTASH_CURRENT_SIGNING_KEY: 'a-fictional',
      QSTASH_NEXT_SIGNING_KEY: 'b-fictional',
    });
    expect(config.qstash.signingKeys).toEqual({ current: 'a-fictional', next: 'b-fictional' });
    expect(config.qstash.url).toBe('https://qstash-eu-central-1.upstash.io');
    expect(config.welcomeEmail.enabled).toBe(true);
    expect(() => testConfig({ QSTASH_CURRENT_SIGNING_KEY: 'only-one' })).toThrow(/QSTASH_NEXT_SIGNING_KEY/);
    expect(() => testConfig({ WELCOME_EMAIL_LOGO_URL: 'http://x.test/a.png' })).toThrow(
      /WELCOME_EMAIL_LOGO_URL/,
    );
  });
});
