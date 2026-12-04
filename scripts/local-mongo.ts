import { mkdirSync } from 'node:fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

/**
 * Docker-free local MongoDB for development: a persistent single-node replica set (transactions work)
 * using the mongod binary that mongodb-memory-server downloads. Data lives in .data/mongo (gitignored).
 * Usage: npm run db:local   then   MONGODB_URI=mongodb://127.0.0.1:27017/blinger_dev?directConnection=true
 */
const dbPath = new URL('../.data/mongo', import.meta.url);
mkdirSync(dbPath, { recursive: true });

const replSet = await MongoMemoryReplSet.create({
  replSet: { name: 'rs0', count: 1, storageEngine: 'wiredTiger' },
  instanceOpts: [
    { port: 27017, dbPath: decodeURIComponent(dbPath.pathname.replace(/^\/([A-Za-z]:)/, '$1')) },
  ],
});

process.stdout.write(
  'Local MongoDB replica set running.\n' +
    'MONGODB_URI=mongodb://127.0.0.1:27017/blinger_dev?directConnection=true\n' +
    'Press Ctrl+C to stop (data persists in .data/mongo).\n',
);

const stop = async () => {
  await replSet.stop({ doCleanup: false });
  process.exit(0);
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
