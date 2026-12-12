// ------------------------------------------------------------------------------------------------
//                startupHoldRelease.test.ts - Close and exit end a process's output hold at once, never as an expiry - Dependencies: processTransport, scripted Codex process
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createCodexAppServerProcessTransport } from '../src/node/processTransport.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';

const BOUND_MS = 130;
const UNREAD = 'diagnostic codex_app_server_configuration_unread_at_exit';
const EXPIRED = 'diagnostic codex_app_server_configuration_hold_expired';

/** A process that holds its output for its own configuration read, which it never answers. */
function holdingTransport(codex: ScriptedCodexProcess, events: string[]) {
  return createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: '/usr/local/bin/codex', workingDirectory: '/workspace', env: {},
    spawner: () => codex.process, awaitOwnConfiguration: true, startDeadline: { timeoutMs: BOUND_MS },
    terminationGracePeriodMs: 200, terminationKillWaitMs: 200,
    stderr: (chunk) => { events.push(`stderr ${Buffer.from(chunk).toString()}`); },
    onFailure: (failure) => { events.push(`diagnostic ${failure.reasonCode}`); },
  });
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test('the provider closing a process releases its held output at once, and nothing follows the close', async () => {
  const events: string[] = [];
  const codex = createScriptedCodexProcess();
  const release = codex.ignoreShutdown();
  const transport = holdingTransport(codex, events);
  codex.writeStderr('startup output\n');
  await tick();
  assert.equal(events.length, 0, 'held until the read answers');

  let atStdin: string[] | undefined;
  codex.process.stdin.once('finish', () => { atStdin = [...events]; });
  // The child keeps running past the bound, then lets its kill through.
  const terminable = setTimeout(release, BOUND_MS * 2);
  await transport.close();
  clearTimeout(terminable);
  assert.deepEqual(atStdin, ['stderr startup output\n', UNREAD]);
  const atClose = [...events];
  await delay(BOUND_MS * 2);
  assert.deepEqual(events, atClose, 'no callback after close returned');
  assert.ok(!events.includes(EXPIRED));
  assert.equal(codex.killed(), true);
});

test('a process that exits releases its held output at once, while a descendant keeps its pipes open', async () => {
  const events: string[] = [];
  const codex = createScriptedCodexProcess();
  const transport = holdingTransport(codex, events);
  codex.writeStderr('fatal output\n');
  await tick();
  (codex.process as unknown as EventEmitter).emit('exit', 1, null);
  assert.deepEqual(events.slice(0, 2), ['stderr fatal output\n', UNREAD]);
  await delay(BOUND_MS * 3);
  assert.ok(!events.includes(EXPIRED), events.join(', '));
  await transport.close();
});
