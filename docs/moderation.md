# Moderation runbook (plan 14)

The moderator's only tool is the CLI, run from the owner's machine against the database in `MONGODB_URI`
(production: set it in your shell for the session, never commit it):

```bash
npm run mod -- queue
npm run mod -- help
```

Every command that changes something needs `--as <your name>` (recorded on the action). `--note "<text>"` adds
an internal note the member never sees. Commands print ids only; `show` prints a case.

## Daily routine (target: every report and appeal handled within 24 hours)

1. `npm run mod -- queue`. Work top to bottom: underage reports, appeals, harassment and scam, other reports,
   ghosting flags, then the photo batch. The second column is how long the item has waited.
2. For a case: `npm run mod -- show <memberId>`. It prints the profile text, age (never the birth date), account age,
   every report with its reason, details and evidence (Break the Ice answer, messages, photo ids), past actions and
   appeals, and photo links signed for about an hour. Open the links in a browser; don't download or forward photos.
3. Decide, then act with one command (below). Each action closes the member's open reports. A case with nothing wrong:
   `dismiss` (the reporter and the member are told nothing).
4. Appeals: `show` the member, re-read the original evidence, then
   `npm run mod -- appeal <appealId> --uphold|--overturn --reply "<short, kind reply>"`. Ideally someone other than
   the person who decided reads the appeal.
5. Photos: `npm run mod -- photos` (a batch of signed links), then `photos-ok <ids…>` for the fine ones and
   `remove <memberId> --photo <id> --category <c>` for any that break the guidelines.
6. Once a day: `npm run mod -- lift-due` (the API also lifts timed suspensions when the member comes back) and
   `npm run mod -- finalize-bans`.

## Actions

| Command                                                              | Effect                                                                                                        | Member sees                                                               |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `warn <id> --category <c>`                                           | recorded only                                                                                                 | a one-time notice with the category, can appeal                           |
| `remove <id> --photo <photoId>` / `--field bio\|prompt\|custom-tags` | hides the photo (slot 1 promotes the next solo photo) or clears the text                                      | a notice naming the part, can appeal                                      |
| `suspend <id> --days <1-90>` / `--indefinite`                        | hidden from everyone, every active match ends (`moderated`), likes kept                                       | the suspended screen with the end date, can appeal                        |
| `ban <id>`                                                           | as suspend, then the account is deleted 14 days later by `finalize-bans` unless an appeal is open or succeeds | "Your account has been removed", can appeal                               |
| `ban <id> --now`                                                     | deletes the account at once and blocks re-signup                                                              | "This account can't be used on Blinger." at sign-in; appeal by email only |
| `dismiss <id>` / `dismiss <id> --ghosting`                           | closes reports (or the ghosting flag) with no action                                                          | nothing                                                                   |
| `restore <id>`                                                       | lifts a suspension or pending ban early                                                                       | the app returns to normal                                                 |

Categories: `fake-profile`, `harassment`, `inappropriate-content`, `underage`, `scam`, `ghosting`, `other`.

### Default responses (a starting point, not a rule)

- **underage** (credible evidence the member is under 18): `ban --now --category underage`.
- **Threats of violence, sexual content involving minors, sextortion:** `ban --now`, and see "Escalation" below.
- **scam** (asking for money, investments, gift cards): `ban --category scam`; `--now` if clearly organised.
- **harassment:** first time and mild, `warn`; repeated or hateful, `suspend --days 7`, then `ban`.
- **inappropriate-content:** `remove` the photo or text; repeated, `suspend`.
- **fake-profile:** stolen photos or impersonation, `ban`; a misleading but real profile, `warn`.
- **ghosting** (12 lapses in 30 days): `warn --category ghosting` or `suspend --days 7 --category ghosting`; never a ban
  for ghosting alone.

## Email appeals

Appeals to `SUPPORT_EMAIL` (including after `ban --now`, when the account no longer exists):

```bash
npm run mod -- appeal-email <memberId> --action <actionId> --text "<summary of the email>" --as <name>
npm run mod -- appeal <appealId> --overturn|--uphold --reply "<text>" --as <name>
```

Reply to the email by hand as well. Overturning a finalised ban removes its ban hashes, so the person can sign up
again (with a new, empty account: the deleted one doesn't come back).

## Escalation

Child sexual abuse material, a child at risk or a credible threat to life are reported to the authorities (in the UK:
the police, and CSAM to the Internet Watch Foundation). That is a legal process outside the app: get legal advice
before launch on what to keep and how. Don't copy, download or forward the material.

## What is kept

`moderation_actions`, `appeals` and `banned_identities` keep ids, categories and the moderator label only, for
`SAFETY_RETENTION_DAYS` (default 730), and outlive account deletion like reports. Ban hashes are HMAC-SHA256 with
`MODERATION_HASH_SECRET` (set on Render; never change it, or existing bans stop matching). Logs carry action ids,
kinds and categories only.
