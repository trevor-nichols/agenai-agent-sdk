import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

// The runner forwards its import to each isolated file process. Restore the file's normal
// arguments before any fixture starts a child, including fork() which inherits execArgv.
if (process.env.NODE_TEST_CONTEXT) {
  const option = process.execArgv.indexOf(`--import=${import.meta.url}`);
  assert(option >= 0, 'Missing explicit file clock import');
  process.execArgv.splice(option, 1);
  const log = new URL(import.meta.url).searchParams.get('output');
  const file = process.argv[1];
  const pid = process.pid;
  const started = Date.now();
  appendFileSync(log, `${JSON.stringify({ event: 'start', file, pid, at: started })}\n`);
  process.once('exit', (code) => {
    const at = Date.now();
    appendFileSync(log, `${JSON.stringify({ event: 'exit', file, pid, at, ms: at - started, code })}\n`);
  });
}
