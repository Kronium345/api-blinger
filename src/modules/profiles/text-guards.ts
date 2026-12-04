/**
 * Checks for member-written text (display name, bio, prompt answer, custom interests). Until there is
 * a moderation queue these are the only guard: no contact details (dating-app scam and off-platform
 * pressure vector) and a small blocklist. This is a STOPGAP, not moderation (docs/decisions.md).
 */

const URL_PATTERN =
  /(https?:\/\/|www\.)|\b[a-z0-9-]+\.(com|co|uk|net|org|io|me|app|ly|gg|tv|link|xyz|info|biz|page)\b/i;
const HANDLE_PATTERN = /(^|[^\p{L}\p{N}])@[\p{L}\p{N}_.]{2,}/u;
/** Nine or more digits, optionally separated: phone numbers, not years or ages. */
const PHONE_PATTERN = /(?:\+?\d[\s().-]{0,2}){9,}/;

/** Words and phrases refused in member text: off-platform contact, sexual services and slurs. */
const BLOCKLIST: readonly string[] = [
  // off-platform contact and payment (common scam routes)
  'onlyfans',
  'fansly',
  'snapchat',
  'whatsapp',
  'telegram',
  'instagram',
  'insta',
  'kik',
  'cashapp',
  'venmo',
  'paypal',
  'revolut',
  // sexual content and services
  'porn',
  'nsfw',
  'nudes',
  'nude',
  'escort',
  'escorting',
  'sugar daddy',
  'sugar baby',
  'sexting',
  // slurs (extend through the moderation plan, not ad hoc)
  'nigger',
  'nigga',
  'coon',
  'wog',
  'paki',
  'chink',
  'spic',
  'kike',
  'faggot',
  'fag',
  'tranny',
  'retard',
];

const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
};

/** Lower case, no accents, common digit-for-letter swaps undone, everything else a single space. */
function foldForMatching(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[013457@$]/g, (c) => LEET[c] ?? c)
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

const BLOCKED = BLOCKLIST.map((entry) => ` ${entry} `);

export function containsContactInfo(text: string): boolean {
  return URL_PATTERN.test(text) || HANDLE_PATTERN.test(text) || PHONE_PATTERN.test(text);
}

export function containsBlockedWord(text: string): boolean {
  const folded = ` ${foldForMatching(text)} `;
  return BLOCKED.some((entry) => folded.includes(entry));
}

/** True when the text may be shown to other members. */
export function isAcceptableText(text: string): boolean {
  return !containsContactInfo(text) && !containsBlockedWord(text);
}

/**
 * Chat between two matched members: links are refused (phishing and scam vector) and so is the
 * blocklist, but phone numbers and handles are allowed, since swapping contacts with a match is normal.
 */
export function isAcceptableChatText(text: string): boolean {
  return !URL_PATTERN.test(text) && !containsBlockedWord(text);
}

/** Trim, collapse whitespace. Comparison key is the case-folded form. */
export function normaliseInterest(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ');
}

export const interestKey = (value: string) => normaliseInterest(value).toLocaleLowerCase('en-GB');

const CUSTOM_INTEREST_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} &-]*$/u;

export function isValidCustomInterest(value: string, minLength: number, maxLength: number): boolean {
  const v = normaliseInterest(value);
  return (
    v.length >= minLength && v.length <= maxLength && CUSTOM_INTEREST_PATTERN.test(v) && isAcceptableText(v)
  );
}

/** Letters (any script), spaces, apostrophes and hyphens; starts and ends with a letter. */
export const DISPLAY_NAME_PATTERN = /^\p{L}(?:[\p{L}\p{M} '’-]*[\p{L}\p{M}])?$/u;
