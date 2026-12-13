// ------------------------------------------------------------------------------------------------
//                loginCancel.test.ts - A waiting sign-in cancel caller receives the attempt's definitive outcome
// ------------------------------------------------------------------------------------------------
// On both entry points: a cancel caller still waiting when Claude Code's login attempt ends (by the cancel, or before it) receives
// `canceled` or `completed`, whether or not a reader still holds the iterable; it gets `accepted` only when its own signal ended its
// wait first. The attempt's outcome reaches a reader still holding the iterable exactly once; a reader that left without it is owed
// one late report, since the cancel's result is the cancel's own receipt.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import {
  createAuthenticationFixture, readProgress, settledWithin, startLogin, type AuthenticationFixture,
} from './support/authenticationFixture.js';
import { openDriverInstance, openTestInstance } from './support/harness.js';
import { until } from './support/realPeer.js';

const lateLogins = (reports: readonly ClaudeCodeDiagnostic[]) => reports
  .filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === 'login').map(({ outcome }) => outcome);

async function signIn(t: Parameters<typeof createAuthenticationFixture>[0], direct: boolean) {
  const fixture = await createAuthenticationFixture(t);
  const reports: ClaudeCodeDiagnostic[] = [];
  const { instance } = await (direct ? openDriverInstance : openTestInstance)(t, [], { credentials: 'harness-login',
    pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env, onDiagnostic: (entry) => reports.push(entry) });
  const { authentication } = instance.adapter;
  if (authentication.kind !== 'supported') return assert.fail('sign-in is supported');
  return { fixture, reports, authentication };
}

/** Every progress status the reader receives until its iterable ends. */
async function rest(events: AsyncIterator<AgentProviderOutput>): Promise<string[]> {
  const seen: string[] = [];
  for (let next = await events.next(); !next.done; next = await events.next()) if (next.value.kind === 'authentication') seen.push(next.value.progress.status);
  return seen;
}

/** The next status read after the user's terminal signed in, which settles the attempt. */
async function confirmedInTerminal(fixture: AuthenticationFixture): Promise<void> {
  await fixture.runInUserTerminal(fixture.claude.path, ['auth', 'login', '--claudeai']);
  const reads = (await fixture.invocations('auth status')).length;
  await until(async () => (await fixture.invocations('auth status')).length > reads, 5_000);
  await delay(1_000);
}

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';

  for (const reader of ['held', 'pulling'] as const) {
    test(`${route}: a waiting cancel caller gets canceled with the sign-in reader ${reader}, which receives it once`, { timeout: 30_000 }, async (t) => {
      const { reports, authentication } = await signIn(t, direct);
      const attemptId = `cancel-${reader}`;
      const events = startLogin({ authentication }, attemptId);
      assert.equal((await readProgress(events)).status, 'awaiting_user');
      const pending = reader === 'pulling' ? events.next() : undefined;
      assert.deepEqual(await authentication.cancel({ attemptId, reason: 'user_requested' }), { status: 'canceled' });
      const pulled = pending ? await pending : undefined;
      const seen = [...(pulled && !pulled.done && pulled.value.kind === 'authentication' ? [pulled.value.progress.status] : []), ...await rest(events)];
      assert.deepEqual(seen, ['canceled']);
      await delay(300);
      assert.deepEqual(lateLogins(reports), []);
    });
  }

  for (const leaving of ['returned', 'thrown', 'aborted by its signal', 'held through the cancel, then returned unread'] as const) {
    test(`${route}: a sign-in reader ${leaving} is owed one late report beside a waiting cancel caller's canceled`, { timeout: 30_000 }, async (t) => {
      const { reports, authentication } = await signIn(t, direct);
      const attemptId = `left-${leaving.split(' ')[0]}`;
      const caller = new AbortController();
      const events = startLogin({ authentication }, attemptId, { signal: caller.signal });
      assert.equal((await readProgress(events)).status, 'awaiting_user');
      if (leaving === 'returned') assert.equal((await events.return!()).done, true);
      if (leaving === 'thrown') await assert.rejects(events.throw!(new Error('The reader stopped.')), /The reader stopped\./);
      if (leaving === 'aborted by its signal') caller.abort();
      assert.deepEqual(await authentication.cancel({ attemptId, reason: 'user_requested' }), { status: 'canceled' });
      if (leaving.startsWith('held')) assert.equal((await events.return!()).done, true);
      assert.deepEqual(await rest(events), []);
      await until(() => lateLogins(reports).length > 0, 5_000);
      await delay(300);
      assert.deepEqual(lateLogins(reports), ['canceled']);
    });
  }

  test(`${route}: a cancel caller leaving before the attempt ends gets accepted; the reader receives canceled once`, { timeout: 30_000 }, async (t) => {
    const { fixture, reports, authentication } = await signIn(t, direct);
    const events = startLogin({ authentication }, 'cancel-left');
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    // The next poll hangs, so the attempt ends only once its status command is stopped.
    await fixture.update({ statusFailure: 'hang' });
    await fixture.waitForDescendant();
    const caller = new AbortController();
    const leaving = Promise.resolve(authentication.cancel({ attemptId: 'cancel-left', reason: 'user_requested', signal: caller.signal }));
    caller.abort();
    assert.deepEqual(await settledWithin(leaving, 250), { status: 'accepted' });
    assert.deepEqual(await rest(events), ['canceled']);
    // The outcome is known now: a later cancel caller who waits receives it, and nothing is reported twice.
    assert.deepEqual(await authentication.cancel({ attemptId: 'cancel-left' }), { status: 'canceled' });
    await delay(300);
    assert.deepEqual(lateLogins(reports), []);
  });

  test(`${route}: a waiting cancel caller after Claude Code confirmed the login gets completed; the reader receives it once`, { timeout: 30_000 }, async (t) => {
    const { fixture, reports, authentication } = await signIn(t, direct);
    const events = startLogin({ authentication }, 'cancel-completed');
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    await confirmedInTerminal(fixture);
    assert.deepEqual(await authentication.cancel({ attemptId: 'cancel-completed', reason: 'user_requested' }), { status: 'completed' });
    assert.deepEqual(await rest(events), ['completed']);
    await delay(300);
    assert.deepEqual(lateLogins(reports), []);
  });
}
