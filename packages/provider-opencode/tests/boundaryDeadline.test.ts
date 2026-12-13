// ------------------------------------------------------------------------------------------------
//                boundaryDeadline.test.ts - A failure close's deadline bounds leaves the instance boundary by that deadline (item 7, reviews 28 A P1-1, 29 A P1-3)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { guardOpenCodeInstance, openCodeDeadlineFailure } from '../src/node/instanceBoundary.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { OpenCodeTeardownError } from '../src/node/teardown.js';

const SECRET = 'test-value-0000-native-teardown-secret';
/** Close's deadline, its timer keeping the test alive: `AbortSignal.timeout`'s does not, and the held refresh holds nothing. */
const deadlineIn = (ms: number) => {
  const ended = new AbortController();
  setTimeout(() => ended.abort(), ms);
  return ended.signal;
};

test('the boundary: a failure close\'s deadline bounds waits for a refresh in flight no later than the deadline, then leaves withheld', async () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [SECRET]);
  const failing = (deadline: AbortSignal) => openCodeDeadlineFailure(new OpenCodeTeardownError('opencode_interrupt_unconfirmed',
    { cause: new Error(`OpenCode said: ${SECRET}`) }), deadline);
  const instance = (deadline: AbortSignal) => guardOpenCodeInstance({ session: { close: () => Promise.reject(failing(deadline)) } } as never, guard) as never as {
    session: { close(): Promise<void> } };
  const read = guard.holding({});
  read.sending(10_000);
  try {
    const started = performance.now();
    const failure = await instance(deadlineIn(300)).session.close().then(() => undefined, (error: unknown) => error as OpenCodeTeardownError);
    assert.ok(performance.now() - started < 600, `the failure left after ${Math.round(performance.now() - started)} ms`);
    assert.ok(failure instanceof OpenCodeTeardownError);
    assert.deepEqual({ reasonCode: failure.reasonCode, name: failure.name, cause: failure.cause, carries: JSON.stringify([failure.message, failure.stack]).includes(SECRET) },
      { reasonCode: 'opencode_interrupt_unconfirmed', name: 'OpenCodeTeardownError', cause: undefined, carries: false });
  } finally {
    read.done(true);
  }
  // With no refresh in flight it leaves at once, guarded whole: its cause kept, the credential replaced.
  const whole = await instance(deadlineIn(300)).session.close().then(() => undefined, (error: unknown) => error as OpenCodeTeardownError);
  assert.equal((whole?.cause as Error | undefined)?.message, 'OpenCode said: [REDACTED]');
});

// Review 29 A P1-3: a refresh that starts once the failure is on its way out, before it leaves, is raced too.
test('the boundary: a refresh starting as a bounded failure crosses it is waited for no later than the deadline', async () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), []);
  const instance = guardOpenCodeInstance({ session: { close: () => Promise.reject(openCodeDeadlineFailure(
    new OpenCodeTeardownError('opencode_interrupt_unconfirmed'), deadlineIn(200))) } } as never, guard) as never as { session: { close(): Promise<void> } };
  let read: ReturnType<typeof guard.holding> | undefined;
  try {
    const closing = instance.session.close().then(() => 'closed', (error: OpenCodeTeardownError) => error.reasonCode);
    queueMicrotask(() => {
      read = guard.holding({});
      read.sending(3_000);
    });
    assert.equal(await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 500, 'still pending'))]), 'opencode_interrupt_unconfirmed');
  } finally {
    read?.done(true);
  }
});
