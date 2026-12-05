import { readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { createLogger } from '../src/lib/logger.js';
import { createYuNetFaceCounter } from '../src/modules/photos/face-counter.js';
import { processImage } from '../src/modules/photos/image-pipeline.js';

// Tunes the main photo face check on a LOCAL folder of consented photos. Read only: nothing is
// copied, uploaded or saved, and only file names and verdicts are printed.
// Usage: npm run faces:eval -- <folder> [--labels labels.csv] [--min-score 0.8] [--min-area 0.03]
// labels.csv (optional): file,group,expected   e.g.  a.jpg,group-1,solo
// `group` is whatever comparison you need (lighting, glasses, skin tone as described by the person
// who consented); it stays on your machine.
const NL = String.fromCharCode(10);
const args = process.argv.slice(2);
const folder = args[0];
const option = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
if (!folder) {
  process.stderr.write(
    'Usage: npm run faces:eval -- <folder> [--labels labels.csv] [--min-score 0.8] [--min-area 0.03]' + NL,
  );
  process.exit(1);
}
const minScore = Number(option('--min-score') ?? 0.8);
const minArea = Number(option('--min-area') ?? 0.03);

type Label = { group: string; expected: string };
const labels = new Map<string, Label>();
const labelsFile = option('--labels');
if (labelsFile) {
  for (const line of (await readFile(labelsFile, 'utf8')).split(/\r?\n/).slice(1)) {
    const [file, group, expected] = line.split(',').map((v) => v.trim());
    if (file && group && expected) labels.set(file, { group, expected });
  }
}

const counter = createYuNetFaceCounter({ minScore, minArea, logger: createLogger({ level: 'warn' }) });
const files = (await readdir(folder)).filter((f) =>
  ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(extname(f).toLowerCase()),
);
const groups = new Map<string, { total: number; wrong: number }>();
let peakRss = 0;

process.stdout.write(`min score ${minScore}, min area ${minArea}, ${files.length} photos` + NL);
for (const file of files) {
  let verdict: string;
  try {
    // The same re-encode the upload does (orientation, 1600 px, no metadata), then the check.
    const { full } = await processImage(await readFile(join(folder, file)));
    verdict = await counter.count(full);
  } catch (error) {
    verdict = `error (${error instanceof Error ? error.message : 'unknown'})`;
  }
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
  const label = labels.get(file);
  const ok = label ? label.expected === verdict : undefined;
  if (label) {
    const g = groups.get(label.group) ?? { total: 0, wrong: 0 };
    g.total += 1;
    if (!ok) g.wrong += 1;
    groups.set(label.group, g);
  }
  process.stdout.write(
    `${file}: ${verdict}${label ? (ok ? '  ok' : `  MISS (expected ${label.expected})`) : ''}` + NL,
  );
}
for (const [group, g] of groups) {
  process.stdout.write(
    `${group}: ${g.total - g.wrong}/${g.total} right (${((100 * g.wrong) / g.total).toFixed(1)}% wrong)` + NL,
  );
}
process.stdout.write(`peak memory: ${Math.round(peakRss / 1024 / 1024)} MB` + NL);
