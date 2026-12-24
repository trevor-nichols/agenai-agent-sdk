import { pathToFileURL } from 'node:url';
import { catalogUnavailable, usage } from './configuration.mjs';

// Refuse old invocations before accessing any manifest, credential source, SDK or Engine.
export async function runCatalog() {
  return catalogUnavailable;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && process.argv[2] === '--help') process.stdout.write(usage);
  else {
    process.stdout.write(`${JSON.stringify(await runCatalog())}\n`);
    process.exitCode = 1;
  }
}
