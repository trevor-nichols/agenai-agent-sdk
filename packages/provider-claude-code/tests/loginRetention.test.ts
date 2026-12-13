// ------------------------------------------------------------------------------------------------
//                loginRetention.test.ts - An ended sign-in attempt keeps only what a later cancel of it returns
// ------------------------------------------------------------------------------------------------
// On both entry points, an instance keeps every attempt id it ran for its whole life: a cancel of an ended attempt returns its outcome,
// and a start reusing its id gets its own refusal. Once an attempt ends, only that outcome stays registered, so thousands of attempts on
// one instance keep a few hundred bytes each rather than the attempt's whole delivery.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

import { createAuthenticationFixture } from './support/authenticationFixture.js';
import { openDriverInstance, openTestInstance } from './support/harness.js';

setFlagsFromString('--expose_gc');
const gc = runInNewContext('gc') as () => void;
const ATTEMPTS = 2_000;
const MAX_BYTES_PER_ENDED_ATTEMPT = 1_024;

async function collectedHeap(): Promise<number> {
  for (let pass = 0; pass < 4; pass += 1) {
    gc();
    await delay(20);
  }
  return process.memoryUsage().heapUsed;
}

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: ${ATTEMPTS} ended sign-in attempts keep only their outcomes`, { timeout: 60_000 }, async (t) => {
    const fixture = await createAuthenticationFixture(t);
    const { instance } = await (direct ? openDriverInstance : openTestInstance)(t, [], { credentials: 'harness-login',
      pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env });
    const { authentication } = instance.adapter;
    if (authentication.kind !== 'supported') return assert.fail('sign-in is supported');
    const startAndCancel = async (attemptId: string) => {
      authentication.start({ attemptId, flow: 'terminal' });
      assert.deepEqual(await authentication.cancel({ attemptId, reason: 'user_requested' }), { status: 'canceled' });
    };
    for (let index = 0; index < 50; index += 1) await startAndCancel(`warm-${index}`);
    const before = await collectedHeap();
    for (let index = 0; index < ATTEMPTS; index += 1) await startAndCancel(`attempt-${index}`);
    await delay(200);
    const perAttempt = ((await collectedHeap()) - before) / ATTEMPTS;
    assert.ok(perAttempt < MAX_BYTES_PER_ENDED_ATTEMPT, `each ended attempt keeps ${Math.round(perAttempt)} bytes`);

    assert.deepEqual(await authentication.cancel({ attemptId: 'attempt-7', reason: 'user_requested' }), { status: 'canceled' });
    const reused = [];
    for await (const output of authentication.start({ attemptId: 'attempt-7', flow: 'terminal' })) {
      if (output.kind === 'authentication' && output.progress.status === 'failed') reused.push(output.progress.error?.code);
    }
    assert.deepEqual(reused, ['claude_code_login_attempt_reused']);
  });
}
