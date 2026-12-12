// ------------------------------------------------------------------------------------------------
//                sessionStop.test.ts - A call refused because the session stopped reports the session's stop (checklist 7)
// ------------------------------------------------------------------------------------------------
// Whatever a call is refused for because the session stopped, the application sees the stop itself, wherever the refusal is raised:
// the close once it began, or Claude Code's end. A turn start (which throws) and a setting (whose result fails) are two such places.

import assert from 'node:assert/strict';
import test from 'node:test';

import { launched, run, select } from './support/planPeer.js';
import { openRealPeer } from './support/realPeer.js';

const code = (error: unknown) => (error as { reasonCode?: string; code?: string }).reasonCode ?? (error as { code?: string }).code;
const failure = (result: unknown) => (result as { status?: string; error?: { code?: string } });

test('after close, a turn and a setting refused because the session stopped report its close', { timeout: 30_000 }, async (t) => {
  const { instance, session } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] }, {}, true);
  const opened = await session();
  await opened.close({ reason: 'shutdown' });
  await assert.rejects(async () => run(opened, 'turn-1', 'default'), (error) => code(error) === 'claude_code_session_closed');
  const selected = failure(await select(opened, 'acceptEdits'));
  assert.deepEqual([selected.status, selected.error?.code], ['failed', 'claude_code_session_closed']);
  await instance.dispose();
});

test('after Claude Code ended, a turn and a setting refused because the session stopped report its end', { timeout: 30_000 }, async (t) => {
  // Claude Code dies during the first turn.
  const { instance, session } = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { kill: 'SIGKILL' }] }, {}, true);
  const opened = await session();
  await run(opened, 'turn-1', 'default').catch(() => []);
  const selected = failure(await select(opened, 'acceptEdits'));
  assert.deepEqual([selected.status, selected.error?.code], ['failed', 'claude_code_process_exited']);
  await assert.rejects(async () => run(opened, 'turn-2', 'default'), (error) => code(error) === 'claude_code_process_exited');
  await opened.close({ reason: 'shutdown' });
  await instance.dispose();
});
