/**
 * Plan 18: downloads DB-IP "IP to Country Lite" (CC BY 4.0, https://db-ip.com) into data/ for the Spark Coach
 * region check. DB-IP publishes it monthly; run this once a month (Render runs it on every build).
 * Usage: npm run geo:update [-- --out data/dbip-country-lite.mmdb]
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Reader, type CountryResponse } from 'maxmind';

const outIndex = process.argv.indexOf('--out');
const out =
  (outIndex > 0 ? process.argv[outIndex + 1] : undefined) ??
  process.env.GEOIP_DB_PATH ??
  'data/dbip-country-lite.mmdb';

const say = (line: string) =>
  process.stdout.write(`${line}
`);
const fail = (line: string) =>
  process.stderr.write(`${line}
`);

async function download(month: string): Promise<Buffer | null> {
  const url = `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`;
  const res = await fetch(url, { headers: { 'User-Agent': 'api-blinger-geo-update' } });
  if (!res.ok) return null;
  return gunzipSync(Buffer.from(await res.arrayBuffer()));
}

const now = new Date();
const thisMonth = now.toISOString().slice(0, 7);
const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
// Early in a month the new file may not be out yet: fall back to last month's.
const bytes = (await download(thisMonth)) ?? (await download(last));
if (!bytes) {
  fail(`Could not download the DB-IP country file for ${thisMonth} or ${last}.`);
  process.exit(1);
}
// Refuse anything that isn't a readable country database.
const probe = new Reader<CountryResponse>(bytes).get('8.8.8.8');
if (!probe?.country?.iso_code) {
  fail('The downloaded file is not a country database.');
  process.exit(1);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(`${out}.tmp`, bytes);
renameSync(`${out}.tmp`, out);
say(`Wrote ${out} (${(bytes.length / 1_048_576).toFixed(1)} MB). IP geolocation by DB-IP (CC BY 4.0).`);
