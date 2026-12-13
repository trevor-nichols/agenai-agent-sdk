import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentCleanupOutcome } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { invoke } from './support/compactionHarness.js';
import { createOpenCodeHarness, openCodeTurn, until } from './support/harness.js';
import { direct, RECORDED, writes } from './support/lifecycleScene.js';

const waiting = Symbol('pending');
const soon = <T>(work: Promise<T>) => Promise.race([work, delay(700, waiting, { ref: false })]);
const rejected = <T>(work: () => T | Promise<T>) => Promise.resolve().then(work).catch((error: unknown) => error);

for (const raw of [true, false]) {
  const route = raw ? 'raw' : 'registry';
  test(`${route} a pre-aborted first close leaves the running turn alone`, { timeout: 12_000 }, async () => {
    const scene = { ...RECORDED, events: [readOpenCodeRecording('native-turn').slice(1, 6)] };
    const harness = raw ? await direct('attached', scene, {}) : await createOpenCodeAttachHarness(scene);
    try {
      const session = await harness.resumeSession();
      const reader = session.startTurn(openCodeTurn('Observe the workspace')).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'OpenCode delivered the prompt');
      const signal = AbortSignal.abort(new DOMException('The close caller already left', 'AbortError'));
      assert.equal(await soon(rejected(() => session.close({ reason: 'shutdown', signal }))), signal.reason);
      await delay(50);
      assert.deepEqual(writes(harness, /\/interrupt$/u), []);
      await session.close({ reason: 'shutdown' });
      assert.equal(writes(harness, /\/interrupt$/u).length, 1);
      await reader.return?.();
    } finally {
      await harness.dispose();
    }
  });

  for (const asynchronous of [false, true]) {
    test(`${route} closing from a successful ${asynchronous ? 'async' : 'sync'} output callback gives the operation its close`, { timeout: 12_000 }, async () => {
      const diagnostics: string[] = [];
      const harness = await createOpenCodeHarness({ events: ['compaction'] }, {
        native: raw, options: { onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) },
      });
      let close: Promise<AgentCleanupOutcome | void> | undefined;
      try {
        const session = await harness.createSession();
        const startClose = () => { close ??= Promise.resolve(session.close({ reason: 'shutdown' })); };
        const callback = asynchronous ? async () => { await Promise.resolve(); startClose(); } : startClose;
        const outcome = await rejected(() => invoke(session, callback));
        assert.ok(close, 'the application callback started close');
        await close;
        assert.ok(outcome instanceof Error, 'the operation reports the close');
        assert.equal(outcome.name, 'AbortError');
        assert.equal(outcome.message, raw ? 'OpenCode work was aborted because the session closed (shutdown).' : 'The provider session was closed.');
        assert.deepEqual(diagnostics.filter((code) => code === 'opencode_application_callback_failed'), []);
      } finally {
        await harness.dispose();
      }
    });
  }
}
