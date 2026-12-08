/**
 * Plan 19: the one welcome email, sent after onboarding saves the profile. Pure: no IO.
 * Warm but discreet: the subject and preview line never say "dating", and no profile details appear.
 * Inline styles and table layout for email clients; colours are the Blinger palette.
 */

export const WEBSITE_URL = 'https://blinger.expo.app';
/** Plan 20: opens the app on a phone that has it (Universal Links / App Links), otherwise a web page. */
export const OPEN_APP_URL = `${WEBSITE_URL}/open`;

/** Brand palette (src/theme/colors.ts in the app). Email clients need literal colours. */
const C = {
  ink: '#291A23',
  copper: '#A44825',
  cream: '#FFF2DD',
  sand: '#F3D0A6',
  plum: '#69445D',
  white: '#FFFFFF',
} as const;

export const WELCOME_SUBJECT = 'Welcome to Blinger';
export const WELCOME_PREVIEW = 'You’re all set. Here’s how Blinger works.';

const POINTS: { title: string; body: string }[] = [
  {
    title: 'Common Ground',
    body: 'Every profile shows the interests and goals you share, so there’s always an easy way to start.',
  },
  {
    title: 'Break the Ice',
    body: 'Each match gets one question. Answer when you like; you’ll see their answer once you’ve both replied. It’s always optional.',
  },
  {
    title: 'Say hello while it’s fresh',
    body: 'A new match closes after 48 hours without a first message, and later if the conversation goes quiet.',
  },
  {
    title: 'You’re in control',
    body: 'Report or block from any profile, match or chat. A person reviews every report.',
  },
  {
    title: 'Your privacy',
    body: 'Change what you share in Profile › Privacy, and download a copy of your data there any time.',
  },
];

export interface WelcomeEmail {
  subject: string;
  html: string;
  text: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only an https URL without quotes, spaces or angle brackets is used; anything else means no image. */
export function safeLogoUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  return /^https:\/\/[^\s"'<>]+$/i.test(raw) ? raw : null;
}

export function buildWelcomeEmail(input: { firstName: string; logoUrl?: string | undefined }): WelcomeEmail {
  const name = input.firstName.trim() || 'there';
  const safeName = escapeHtml(name);
  const logo = safeLogoUrl(input.logoUrl);
  const support = `${WEBSITE_URL}/support`;
  const privacy = `${WEBSITE_URL}/privacy`;

  const header = logo
    ? `<tr><td style="padding:0;background:${C.ink};"><img src="${escapeHtml(logo)}" alt="Blinger" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;" /></td></tr>`
    : `<tr><td style="padding:28px;background:${C.ink};text-align:center;font-size:28px;font-weight:700;color:${C.cream};letter-spacing:0.5px;">Blinger</td></tr>`;

  const points = POINTS.map(
    (p) => `
          <tr>
            <td style="padding:0 0 16px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
                <td width="22" valign="top" style="padding-top:2px;color:${C.copper};font-size:16px;line-height:22px;">&#10022;</td>
                <td style="font-size:15px;line-height:22px;color:${C.ink};">
                  <strong style="color:${C.ink};">${escapeHtml(p.title)}</strong><br />
                  <span style="color:${C.plum};">${escapeHtml(p.body)}</span>
                </td>
              </tr></table>
            </td>
          </tr>`,
  ).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${WELCOME_SUBJECT}</title></head>
<body style="margin:0;padding:0;background:${C.cream};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(WELCOME_PREVIEW)}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${C.cream};">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;background:${C.white};border-radius:16px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
        ${header}
        <tr><td style="padding:32px 28px 8px;">
          <p style="margin:0 0 8px;font-size:22px;line-height:28px;font-weight:700;color:${C.ink};">Hi ${safeName},</p>
          <p style="margin:0 0 24px;font-size:15px;line-height:22px;color:${C.plum};">Welcome to Blinger. Your profile is ready. Different roots. Real connections.</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-left:4px solid ${C.copper};background:${C.cream};border-radius:12px;">
            <tr><td style="padding:20px 20px 4px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${points}
              </table>
            </td></tr>
          </table>
          <p style="margin:24px 0 0;text-align:center;">
            <a href="${OPEN_APP_URL}" style="display:inline-block;background:${C.copper};color:${C.cream};text-decoration:none;font-weight:600;font-size:15px;padding:14px 28px;border-radius:999px;">Open Blinger</a>
          </p>
        </td></tr>
        <tr><td style="padding:24px 28px 28px;font-size:13px;line-height:19px;color:${C.plum};">
          <p style="margin:0 0 8px;">Questions? <a href="${support}" style="color:${C.copper};">Visit Support</a> · <a href="${privacy}" style="color:${C.copper};">Privacy Policy</a></p>
          <p style="margin:0;">This is the only welcome email we send. You’re getting it because you finished setting up a Blinger account with this address.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    `Hi ${name},`,
    '',
    'Welcome to Blinger. Your profile is ready. Different roots. Real connections.',
    '',
    ...POINTS.flatMap((p) => [`* ${p.title}: ${p.body}`]),
    '',
    `Open Blinger: ${OPEN_APP_URL}`,
    `Support: ${support}`,
    `Privacy Policy: ${privacy}`,
    '',
    'This is the only welcome email we send. You’re getting it because you finished setting up a Blinger account with this address.',
  ].join('\n');

  return { subject: WELCOME_SUBJECT, html, text };
}
