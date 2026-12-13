/**
 * Age assurance (plan 22): who must prove they're 18+ with a photo-ID check. Pure, so every row of the
 * plan's table has a unit test. The inputs are free signals only: the declared age, the store's age range,
 * an open underage report and a moderator's request. Never photos, names, the area, self-identification,
 * "Show me", messages, Coach input or anything that guesses age from appearance or behaviour.
 */

export const AGE_ASSURANCE_MODES = ['off', 'risk', 'everyone'] as const;
export type AgeAssuranceMode = (typeof AGE_ASSURANCE_MODES)[number];

export const AGE_STATUSES = [
  'not_required',
  'check_required',
  'pending',
  'passed',
  'needs_review',
  'blocked',
  'underage',
] as const;
export type AgeStatus = (typeof AGE_STATUSES)[number];

/** The rule that made a check necessary. Never the signal values themselves. */
export const AGE_REASONS = ['everyone', 'age_band', 'store_signal', 'report', 'moderator'] as const;
export type AgeReason = (typeof AGE_REASONS)[number];

/** The store's age range as the app reports it: only ever one of these three. */
export const STORE_AGE_SIGNALS = ['adult', 'under18', 'unknown'] as const;
export type StoreAgeSignal = (typeof STORE_AGE_SIGNALS)[number];

/** Statuses that may use discovery, likes, matches and chat. */
export const CLEARED_STATUSES: readonly AgeStatus[] = ['not_required', 'passed'];
export const isCleared = (status: AgeStatus) => CLEARED_STATUSES.includes(status);

export interface AgeSignals {
  /** Whole years from the profile's birth date; null before onboarding saves it. */
  declaredAge: number | null;
  storeSignal: StoreAgeSignal;
  openUnderageReport: boolean;
  moderatorRequest: boolean;
  /** What's recorded now (null = never assessed). */
  current: AgeStatus | null;
  currentReason: AgeReason | null;
}

export interface AgeDecision {
  status: AgeStatus;
  reason: AgeReason | null;
}

/**
 * The plan 22 table. Outcomes that only a check or a person can change (underage, passed, a check in
 * progress, one waiting on a moderator, a store "under 18") are never undone by the rules.
 */
export function decideAgeAssurance(
  signals: AgeSignals,
  rules: { mode: Exclude<AgeAssuranceMode, 'off'>; checkUnder: number },
): AgeDecision {
  const keep = (): AgeDecision => ({
    status: signals.current ?? 'not_required',
    reason: signals.currentReason,
  });
  const { current } = signals;

  if (current === 'underage') return keep();
  // A moderator's request is the only thing that sends a member who passed back to a check.
  if (current === 'passed' && !signals.moderatorRequest) return keep();
  if (current === 'pending' || current === 'needs_review') return keep();
  if (signals.storeSignal === 'under18') return { status: 'blocked', reason: 'store_signal' };
  if (current === 'blocked') return keep();
  if (rules.mode === 'everyone') return { status: 'check_required', reason: 'everyone' };
  if (signals.moderatorRequest) return { status: 'check_required', reason: 'moderator' };
  if (signals.openUnderageReport) return { status: 'check_required', reason: 'report' };
  if (signals.declaredAge !== null && signals.declaredAge < rules.checkUnder)
    return { status: 'check_required', reason: 'age_band' };
  // Once required, a check stays required until it's passed (a closed report doesn't lift it).
  if (current === 'check_required') return keep();
  return { status: 'not_required', reason: null };
}

/** Didit's session statuses (case-sensitive, docs.didit.me, 2026-12-11). */
export type ProviderStatus =
  | 'Not Started'
  | 'In Progress'
  | 'In Review'
  | 'Resubmitted'
  | 'Approved'
  | 'Declined'
  | 'Abandoned'
  | 'Expired'
  | 'Kyc Expired'
  | (string & {});

export interface CheckOutcome {
  /** The new status, or null to leave it pending (the check isn't finished). */
  status: Exclude<AgeStatus, 'not_required' | 'blocked'> | null;
  /** Whether the provider's copy can be deleted now (kept while a moderator still needs it). */
  deleteSession: boolean;
}

/**
 * Turns a finished check into a status. `documentAge` is the age on the ID (UK date), `sameBirthDate`
 * whether its date of birth equals the one the member declared. An under-18 ID is final whatever else
 * happened; an approved check whose date differs goes to a person, never to an automatic refusal.
 */
export function outcomeOfCheck(input: {
  providerStatus: ProviderStatus;
  documentAge: number | null;
  sameBirthDate: boolean;
}): CheckOutcome {
  const { providerStatus, documentAge } = input;
  if (
    documentAge !== null &&
    documentAge < 18 &&
    (providerStatus === 'Approved' || providerStatus === 'Declined')
  )
    return { status: 'underage', deleteSession: true };
  switch (providerStatus) {
    case 'Approved':
      if (documentAge === null) return { status: 'needs_review', deleteSession: false };
      return input.sameBirthDate
        ? { status: 'passed', deleteSession: true }
        : { status: 'needs_review', deleteSession: false };
    case 'Declined':
    case 'Abandoned':
    case 'Expired':
    case 'Kyc Expired':
      return { status: 'check_required', deleteSession: true };
    default:
      return { status: null, deleteSession: false };
  }
}
