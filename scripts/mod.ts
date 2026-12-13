import { loadConfig } from '../src/config/index.js';
import { createProviders, createServices } from '../src/container.js';
import { createDatabase } from '../src/database/mongo.js';
import { AppError } from '../src/lib/errors.js';
import { systemClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';
import {
  POLICY_CATEGORIES,
  REMOVABLE_PARTS,
  type PolicyCategory,
  type RemovablePart,
} from '../src/modules/moderation/moderation.model.js';

// Moderation (plan 14): the moderator's only tool. Runs from the owner's machine against the database
// in MONGODB_URI. See docs/moderation.md for the daily routine. Usage: npm run mod -- <command> [options]
const USAGE = `Usage: npm run mod -- <command> [options]

  queue                                   everything waiting, in handling order
  show <memberId>                         a member's case (profile, photos, reports, history)
  warn <memberId> --category <c>
  remove <memberId> --photo <id> | --field bio|prompt|custom-tags  --category <c>
  suspend <memberId> --days <1-90> | --indefinite  --category <c>
  ban <memberId> --category <c> [--now]
  dismiss <memberId> [--ghosting]         close reports (or the ghosting flag) with no action
  restore <memberId>                      lift a suspension or pending ban early
  appeal <appealId> --uphold|--overturn --reply "<text>"
  appeal-email <memberId> --action <actionId> --text "<text>"
  photos [--limit 20]                     photos to review, with 1-hour links
  photos-ok <photoId> [<photoId> ...]     mark photos reviewed
  lift-due                                lift timed suspensions that have ended
  finalize-bans                           delete banned accounts past their appeal window
  age-decide <memberId> --pass|--underage|--retry
                                          decide an age check waiting for a person (read it in Didit first)
  age-recheck <memberId>                  send a member back to the photo-ID age check

  Every command that changes something needs --as <your name>. Optional: --note "<internal note>".
  Categories: ${POLICY_CATEGORIES.join(', ')}`;

const out = (line = '') => process.stdout.write(`${line}\n`);

function parse(argv: string[]) {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(arg.slice(2), next);
        i += 1;
      } else {
        flags.set(arg.slice(2), true);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const { positional, flags } = parse(process.argv.slice(2));
const [command, ...args] = positional;
if (!command || command === 'help') {
  out(USAGE);
  process.exit(command ? 0 : 1);
}

const text = (name: string) => {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
};
const need = (name: string) => text(name) ?? fail(`Missing --${name}.\n\n${USAGE}`);
const member = () => args[0] ?? fail(`Missing the member id.\n\n${USAGE}`);
const moderator = () => {
  const as = need('as');
  if (as.length > 40) fail('--as must be at most 40 characters.');
  return as;
};
const category = (): PolicyCategory => {
  const value = need('category');
  if (!(POLICY_CATEGORIES as readonly string[]).includes(value))
    fail(`Unknown category. Use one of: ${POLICY_CATEGORIES.join(', ')}`);
  return value as PolicyCategory;
};
const note = () => text('note');
const ago = (since: Date) => {
  const hours = (Date.now() - since.getTime()) / 3_600_000;
  return hours < 48 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} d`;
};

const config = loadConfig();
const logger = createLogger({ level: 'error' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const services = createServices({
  config,
  connection: database.connection,
  providers: createProviders(config),
  clock: systemClock,
  logger,
  faceCounter: null, // moderation never counts faces
});
const mod = services.moderation;
const base = config.publicApiUrl ?? `http://localhost:${config.port}`;

try {
  switch (command) {
    case 'queue': {
      const items = await mod.queue();
      if (items.length === 0) out('Nothing waiting.');
      for (const item of items)
        out(`${item.group.padEnd(9)} ${ago(item.since).padStart(5)}  ${item.id || '-'}  ${item.summary}`);
      break;
    }
    case 'show': {
      const c = await mod.show(member());
      out(JSON.stringify({ ...c, photos: c.photos.map((p) => ({ ...p, url: base + p.url })) }, null, 2));
      break;
    }
    case 'warn': {
      const action = await mod.warn(member(), { category: category(), moderator: moderator(), note: note() });
      out(`Warned. Action ${action._id}; ${action.reportIds.length} report(s) closed.`);
      break;
    }
    case 'remove': {
      const photoId = text('photo');
      const field = text('field');
      const part: RemovablePart = photoId
        ? 'photo'
        : ((field === 'custom-tags' ? 'custom-tags' : field) as RemovablePart);
      if (!(REMOVABLE_PARTS as readonly string[]).includes(part))
        fail('Use --photo <id> or --field bio|prompt|custom-tags.');
      const action = await mod.remove(member(), {
        part,
        photoId,
        category: category(),
        moderator: moderator(),
        note: note(),
      });
      out(`Removed ${part}. Action ${action._id}.`);
      break;
    }
    case 'suspend': {
      const days = flags.has('indefinite') ? null : Number(need('days'));
      const { action, matchesEnded } = await mod.suspend(member(), {
        days,
        category: category(),
        moderator: moderator(),
        note: note(),
      });
      out(
        `Suspended${action.endsAt ? ` until ${action.endsAt.toISOString()}` : ' indefinitely'}. Action ${action._id}; ${matchesEnded} match(es) ended.`,
      );
      break;
    }
    case 'ban': {
      const { action, matchesEnded, finalized } = await mod.ban(member(), {
        now: flags.has('now'),
        category: category(),
        moderator: moderator(),
        note: note(),
      });
      out(
        finalized
          ? `Banned now: account deleted and sign-in blocked. Action ${action._id}.`
          : `Ban pending: the account is deleted on ${action.banFinalizeAt?.toISOString()} unless an appeal succeeds (run finalize-bans after that). Action ${action._id}; ${matchesEnded} match(es) ended.`,
      );
      break;
    }
    case 'dismiss': {
      const action = await mod.dismiss(member(), {
        ghosting: flags.has('ghosting'),
        moderator: moderator(),
        note: note(),
      });
      out(`Dismissed. Action ${action._id}; ${action.reportIds.length} report(s) closed.`);
      break;
    }
    case 'restore': {
      const action = await mod.restore(member(), { moderator: moderator(), note: note() });
      out(`Restored. Action ${action._id}.`);
      break;
    }
    case 'appeal': {
      const appealId = args[0] ?? fail('Missing the appeal id.');
      const outcome = flags.has('overturn')
        ? 'overturned'
        : flags.has('uphold')
          ? 'upheld'
          : fail('Use --uphold or --overturn.');
      const result = await mod.decideAppeal(appealId, {
        outcome,
        reply: need('reply'),
        moderator: moderator(),
      });
      out(`Appeal ${result.outcome}.${result.restored ? ` ${result.restored}.` : ''}`);
      break;
    }
    case 'appeal-email': {
      moderator();
      const result = await mod.logEmailAppeal({
        memberId: member(),
        actionId: need('action'),
        text: need('text'),
      });
      out(
        `Logged. Appeal ${result.appealId}: decide it with \`appeal ${result.appealId} --uphold|--overturn\`.`,
      );
      break;
    }
    case 'photos': {
      const limit = Math.min(100, Math.max(1, Number(text('limit') ?? 20)));
      const rows = await mod.photosToReview(limit);
      if (rows.length === 0) out('No photos to review.');
      for (const p of rows)
        out(
          `${p.id}  member ${p.ownerId}  slot ${p.position + 1}  ${ago(p.uploadedAt)} ago\n  ${base + p.url}`,
        );
      if (rows.length) out(`\nThen: npm run mod -- photos-ok ${rows.map((p) => p.id).join(' ')} --as <name>`);
      break;
    }
    case 'photos-ok': {
      moderator();
      if (args.length === 0) fail('Name at least one photo id.');
      const { reviewed } = await mod.markPhotosReviewed(args);
      out(`${reviewed} photo(s) marked reviewed.`);
      break;
    }
    case 'lift-due': {
      const { lifted } = await mod.liftDue();
      out(`${lifted} suspension(s) lifted.`);
      break;
    }
    case 'finalize-bans': {
      const { finalized, waitingOnAppeal } = await mod.finalizeBans();
      out(`${finalized} ban(s) finalised; ${waitingOnAppeal} waiting on an open appeal.`);
      break;
    }
    case 'age-decide': {
      const outcome = flags.has('pass')
        ? 'pass'
        : flags.has('underage')
          ? 'underage'
          : flags.has('retry')
            ? 'retry'
            : fail('Use --pass, --underage or --retry.');
      const status = await services.ageAssurance.decide(member(), outcome, moderator());
      out(`Age check decided: ${status}. The provider's copy is deleted.`);
      break;
    }
    case 'age-recheck': {
      const status = await services.ageAssurance.recheck(member(), moderator());
      out(`Age check status: ${status}.`);
      break;
    }
    default:
      fail(`Unknown command "${command}".\n\n${USAGE}`);
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `${error instanceof AppError || error instanceof Error ? error.message : String(error)}\n`,
  );
} finally {
  await database.disconnect();
}
