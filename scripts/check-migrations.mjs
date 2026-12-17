// Fails the build if a file in /migrations isn't listed in worker/lib/migrate.ts,
// because the Worker would never apply it.
import { readdirSync, readFileSync } from 'node:fs';

const files = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql'));
const source = readFileSync(new URL('../worker/lib/migrate.ts', import.meta.url), 'utf8');
const missing = files.filter((f) => !source.includes(`name: '${f}'`) || !source.includes(`/migrations/${f}'`));
if (missing.length) {
  console.error(`Add these migrations to worker/lib/migrate.ts: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`Migrations listed: ${files.length}`);
