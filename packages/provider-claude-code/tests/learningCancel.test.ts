// ------------------------------------------------------------------------------------------------
//                learningCancel.test.ts - A held learning read never outlives an abort, a close or a dispose
// ------------------------------------------------------------------------------------------------
// With the read Claude Code's start or a turn's prompt waits for held open, an abort, a close or the
// instance's dispose ends the wait at once and nothing native starts after it: no Claude, no probe, no
// prompt. A steer arriving during the wait is answered at once and never written later.

import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { openDriverInstance, openTestInstance, openTestSession, sessionConfiguration, temporaryDirectory, writeProbeClaude } from './support/harness.js';
import { gate, TEXT, withSlowSettings } from './support/learning.js';

const settles = <T>(promise: Promise<T>, limit = 1_000) => Promise.race([promise.then(() => 'settled', () => 'settled'), delay(limit).then(() => 'waiting')]);

test('an aborted opening, and a disposed instance, end the wait before Claude starts, and Claude never starts, warm or cold', { timeout: 60_000 }, async (t) => {
  for (const [ending, warm] of [['abort', false], ['dispose', false], ['abort', true], ['dispose', true]] as const) {
    const { sdk, instance, directory } = await openDriverInstance(t, ['structured-output']);
    // A warm instance knows Claude's version already: the opening's own read is the one held.
    if (warm) await instance.checkReadiness();
    const project = join(directory, 'project');
    await withSlowSettings(join(project, '.claude', 'settings.json'), async () => {
      const controller = new AbortController();
      const opening = Promise.resolve(instance.adapter.createSession({ sessionId: parseAgentSessionId(`claude-${ending}`), workingDirectory: project,
        configuration: sessionConfiguration, onBindingCreated: () => undefined, signal: controller.signal } as never));
      await delay(100);
      if (ending === 'abort') controller.abort(new Error('the application canceled the opening'));
      else void instance.dispose();
      assert.equal(await settles(opening), 'settled', `the ${ending} ended the wait`);
      await assert.rejects(opening);
      assert.deepEqual([sdk.received.starts.length, sdk.received.options.length], [0, 0], 'Claude never started');
    });
  }
});

test('a disposed instance ends a probe\'s wait, and `claude auth status` never starts', { timeout: 30_000 }, async (t) => {
  const bin = await temporaryDirectory(t);
  const log = join(bin, 'invocations.log');
  const wrapper = join(bin, 'claude-logged');
  await writeFile(wrapper, `#!/bin/sh\necho "$*" >> "${log}"\nexec "${await writeProbeClaude(bin)}" "$@"\n`);
  await chmod(wrapper, 0o755);
  const { instance, directory } = await openDriverInstance(t, [], { pathToClaudeCodeExecutable: wrapper });
  await instance.checkReadiness();
  const statuses = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'auth status --json').length;
  const before = await statuses();
  await withSlowSettings(join(directory, '.claude', 'settings.json'), async () => {
    const read = Promise.resolve(instance.authenticationState!.read());
    await delay(100);
    void instance.dispose();
    assert.equal(await settles(read), 'settled');
    await delay(100);
    assert.equal(await statuses(), before, 'no status command started');
  });
});

test('closing a session ends a turn\'s wait for its read, and its prompt is never written', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  // The provider's own close, without the registry ending the turn first.
  const { sdk, instance, directory } = await openDriverInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 } }, reads);
  const { session } = await openTestSession(instance as never, directory);
  reads.arm();
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-closed'), interactionMode: 'default', parts: TEXT });
  const reading = (async () => { try { for await (const _ of execution.outputs) { /* read to its end */ } } catch { /* a closed turn may reject */ } })();
  await delay(100);
  assert.equal(await settles(Promise.resolve(session.close({ reason: 'shutdown' })), 2_000), 'settled', 'close never waits for the read');
  assert.equal(await settles(reading, 2_000), 'settled');
  reads.release();
  await delay(100);
  assert.equal(sdk.received.userMessages.length, 0, 'nothing reached Claude');
});

test('a steer while the prompt waits for the read is answered at once and never written later', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  const { sdk, instance, directory } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 } }, reads);
  const { session } = await openTestSession(instance, directory);
  reads.arm();
  const turnId = parseAgentTurnId('turn-steered');
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: TEXT });
  const reading = (async () => { for await (const _ of execution.outputs) { /* read to its end */ } })();
  await delay(100);
  assert.equal(session.steering.kind, 'supported');
  const steered = Promise.resolve(session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Steer it.' }] }));
  assert.equal(await settles(steered), 'settled', 'the steer was answered while the read was held');
  assert.equal(((await steered.catch((error: unknown) => ({ status: 'rejected', error }))) as { status: string }).status, 'rejected');
  reads.release();
  await reading;
  assert.equal(sdk.received.userMessages.length, 1, 'only the prompt reached Claude');
  assert.ok(!JSON.stringify(sdk.received.userMessages).includes('Steer it.'));
  await session.close({ reason: 'shutdown' });
});

test('disposing the instance while a turn\'s settings reply is held ends the wait, and its prompt is never written later', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  const { sdk, instance, directory } = await openDriverInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 } }, reads);
  const { session } = await openTestSession(instance as never, directory);
  t.after(() => session.close({ reason: 'shutdown' }));
  reads.arm();
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-disposed'), interactionMode: 'default', parts: TEXT });
  const reading = (async () => { try { for await (const _ of execution.outputs) { /* read to its end */ } } catch { /* refused */ } })();
  await delay(100);
  await instance.dispose();
  assert.equal(await settles(reading, 2_000), 'settled', 'the turn ended with the dispose');
  reads.release();
  await delay(200);
  assert.equal(sdk.received.userMessages.length, 0, 'nothing reached Claude after the dispose');
});

test('a plan turn\'s interrupt settles within its grace though Claude withholds both its settings reply and the mode setter\'s', { timeout: 30_000 }, async (t) => {
  let release!: () => void;
  let held = false;
  const withheld = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => release());
  const { sdk, instance, directory } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000, interruptGraceMs: 200 } },
    { holdReads: (action) => (held && ['getSettings', 'setPermissionMode'].includes(action) ? withheld : undefined) });
  const { session } = await openTestSession(instance, directory);
  t.after(() => session.close({ reason: 'shutdown' }));
  held = true;
  const turnId = parseAgentTurnId('turn-plan-withheld');
  const execution = session.startTurn({ turnId, interactionMode: 'plan', parts: TEXT });
  const reading = (async () => { try { for await (const _ of execution.outputs) { /* read to its end */ } } catch { /* canceled */ } })();
  await delay(100);
  assert.ok(sdk.received.controls.some((control) => control.action === 'setPermissionMode'), 'the mode setter was dispatched');
  if (session.interruption.kind !== 'supported') return assert.fail('interruption is supported');
  const interrupted = Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' }));
  assert.equal(await settles(interrupted, 1_000), 'settled', 'the interrupt settled within its grace');
  assert.equal(await settles(reading, 1_000), 'settled');
  assert.equal(sdk.received.userMessages.length, 0, 'no prompt reached Claude');
});

test('an opening on a cold instance never joins the version probe\'s held read: its own abort ends its wait at once', { timeout: 30_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  // Held before the instance exists: its own version probe, started as it is created, waits on the same file.
  await withSlowSettings(join(home, '.claude', 'settings.json'), async () => {
    const { sdk, instance } = await openDriverInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 },
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
    const controller = new AbortController();
    const opening = Promise.resolve(instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-cold'), workingDirectory: home,
      configuration: sessionConfiguration, onBindingCreated: () => undefined, signal: controller.signal } as never));
    await delay(100);
    controller.abort(new Error('the application canceled the opening'));
    assert.equal(await settles(opening), 'settled', 'the abort ended the opening\'s own wait');
    await assert.rejects(opening);
    assert.equal(sdk.received.options.length, 0, 'Claude never started');
  });
});
