// ------------------------------------------------------------------------------------------------
//                sendCensus.mjs - The run-time half of item 7's census: every platform `fetch` the provider makes, over the suite
// ------------------------------------------------------------------------------------------------
// Plain JavaScript, imported by the home guard before any test module. The static census (`symbolCensus.ts`) resolves
// every call TypeScript can; this one sees what it cannot (a cast to `any`, a computed key, reflection): each `fetch` a
// frame of the provider's source makes must come through the transport's primitive (`transport/client.ts`) or the
// account quota's own route to OpenCode Go (`accountQuota/control.ts`). One that does not fails the test process.

import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = `${join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')}${sep}`;
const ALLOWED = [join('node', 'transport', 'client.ts'), join('node', 'accountQuota', 'control.ts')];
const bypasses = new Set();
const platform = globalThis.fetch;

globalThis.fetch = Object.assign(function censusedFetch(...args) {
  const frames = (new Error().stack ?? '').split('\n').map((line) => /\((.*?):\d+:\d+\)$|at (.*?):\d+:\d+$/u.exec(line.trim()))
    .flatMap((match) => (match ? [(match[1] ?? match[2]).replace(/^file:\/\//u, '')] : [])).filter((file) => file.startsWith(SOURCE));
  if (frames.length > 0 && !frames.some((file) => ALLOWED.some((allowed) => file === `${SOURCE}${allowed}`))) bypasses.add(frames[0].slice(SOURCE.length));
  return platform.apply(this, args);
}, platform);

process.on('exit', () => {
  if (bypasses.size === 0) return;
  process.stderr.write(`The provider sent a request outside the transport's one primitive:\n${[...bypasses].sort().join('\n')}\n`);
  process.exitCode = 1;
});
