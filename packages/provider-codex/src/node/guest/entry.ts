// ------------------------------------------------------------------------------------------------
//                entry.ts - Single-operation process installed in the read-only Linux guest image
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { GuestFailure, requireGuest, workspace, type GuestMessage, type Purpose } from './contract.js';
import { runOperation } from './session.js';
import { nativeEnvironment, openStore, verifyStore } from './store.js';
import { hostDecision, nativeChannel } from './transport.js';

function emit(message: GuestMessage) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function supervise(purpose: Purpose, lifetime: AbortController) {
  const { signal } = lifetime;
  const decision = hostDecision(process.stdin, lifetime);
  const env = nativeEnvironment(process.env);
  const checkFinal = await openStore(purpose);
  signal.throwIfAborted();
  const child = spawn('/usr/local/bin/codex', [
    '--no-daemon', '-c', 'cli_auth_credentials_store="file"', 'app-server', '--forced-login-method', 'chatgpt', '--stdio',
  ], { env, cwd: workspace, stdio: 'pipe' });
  const closed = Promise.withResolvers<void>();
  let closing = false;
  const stop = () => { child.kill('SIGKILL'); };
  signal.addEventListener('abort', stop, { once: true });
  child.on('error', () => lifetime.abort(new GuestFailure('unavailable')));
  child.once('close', (code) => {
    if (!closing || code !== 0) lifetime.abort(new GuestFailure());
    closed.resolve();
  });
  const server = nativeChannel(child, lifetime);
  try {
    await runOperation({ purpose, server, decision, verifyStore, emit });
    closing = true;
    child.stdin.end();
  } catch (error) {
    lifetime.abort(error);
  } finally {
    // A terminal event cannot release the lease while Codex still owns the credential path.
    await closed.promise;
    signal.removeEventListener('abort', stop);
  }
  signal.throwIfAborted();
  await checkFinal();
  signal.throwIfAborted();
}

const lifetime = new AbortController();
const cancel = () => lifetime.abort(new GuestFailure('cancelled'));
process.once('SIGTERM', cancel);
process.once('SIGINT', cancel);
process.stdout.on('error', cancel);
const purpose = process.argv[2];
const deadline = setTimeout(() => lifetime.abort(new GuestFailure('expired')), purpose === 'login' ? 720_000 : 120_000);
try {
  requireGuest(process.argv.length === 3
    && (purpose === 'login' || purpose === 'work' || purpose === 'verify' || purpose === 'logout'), 'unavailable');
  await supervise(purpose, lifetime);
  emit({ kind: 'completed' });
} catch (error) {
  process.exitCode = 1;
  emit({ kind: 'failed', reason: error instanceof GuestFailure ? error.reason : 'native_failure' });
} finally {
  clearTimeout(deadline);
  process.stdin.destroy();
}
