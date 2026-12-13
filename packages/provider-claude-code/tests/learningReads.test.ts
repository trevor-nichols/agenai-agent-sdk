// ------------------------------------------------------------------------------------------------
//                learningReads.test.ts - Claude Code's configuration is read before the native step it protects
// ------------------------------------------------------------------------------------------------
// The files Claude Code will load are read before Claude starts (a session, a probe), and Claude's own
// report of what it loaded before each prompt is written. Each wait ends at its bound, counted from when
// its read was sent, and the step goes on with a content-free warning; a read in flight is joined. Nothing
// published waits, and no control does: an interrupt, a permission answer, Claude's own withdrawal of a
// prompt, and a cancellation while the prompt waits (nothing reaches Claude then).
// The controls that never wait, a value learned mid-stream, FIFOs and the warning's place are in tests/learningControls.test.ts.

import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory, writeProbeClaude } from './support/harness.js';
import { gate, TEXT, UNSETTLED, until, withSlowSettings } from './support/learning.js';
import { code, echoing, PLACEHOLDER, reasons } from './support/learningTurns.js';

test('Claude Code starts only after the files it will read are read, and what they name is protected from its first output', { timeout: 30_000 }, async (t) => {
  const token = 'FAKE-settings-auth-token-0001';
  const { sdk, instance, directory } = await openTestInstance(t, [echoing(`upstream said ${token} here`)]);
  const project = join(directory, 'project');
  await withSlowSettings(join(project, '.claude', 'settings.json'), async (answer) => {
    const opening = openTestSession(instance, project);
    await delay(200);
    assert.equal(sdk.received.options.length, 0, 'Claude is not started while its configuration files are read');
    await answer({ env: { ANTHROPIC_AUTH_TOKEN: token } });
    const { session } = await opening;
    assert.equal(sdk.received.options.length, 1);
    const published = JSON.stringify((await runTestTurn(session as never, 'Name it.', () => undefined)).outputs);
    assert.ok(!published.includes(token) && published.includes(`upstream said ${PLACEHOLDER} here`), published.slice(0, 300));
    await session.close({ reason: 'shutdown' });
  });
});

test('the wait before Claude starts ends at its bound: Claude starts with what is known, and a content-free diagnostic says so', { timeout: 30_000 }, async (t) => {
  const { sdk, instance, directory, diagnostics } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 300 } });
  const project = join(directory, 'project');
  await withSlowSettings(join(project, '.claude', 'settings.json'), async () => {
    const started = Date.now();
    const { session } = await openTestSession(instance, project);
    const waited = Date.now() - started;
    assert.ok(waited >= 280 && waited < 3_000, `the opening waited ${waited} ms`);
    assert.equal(sdk.received.options.length, 1);
    assert.ok(reasons(diagnostics).includes(UNSETTLED));
    await session.close({ reason: 'shutdown' });
  });
});

test('a probe starts only after the files Claude Code will read are read', { timeout: 30_000 }, async (t) => {
  const bin = await temporaryDirectory(t);
  const log = join(bin, 'invocations.log');
  const wrapper = join(bin, 'claude-logged');
  await writeFile(wrapper, `#!/bin/sh\necho "$*" >> "${log}"\nexec "${await writeProbeClaude(bin)}" "$@"\n`);
  await chmod(wrapper, 0o755);
  const { instance, directory } = await openTestInstance(t, [], { pathToClaudeCodeExecutable: wrapper });
  // The instance's own first probe and status read, and the reads before them, are done.
  await instance.checkReadiness();
  const statuses = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'auth status --json').length;
  const before = await statuses();
  await withSlowSettings(join(directory, '.claude', 'settings.json'), async (answer) => {
    const read = instance.authenticationState!.read();
    await delay(200);
    assert.equal(await statuses(), before, '`claude auth status` waits for the read');
    await answer({});
    await read;
    assert.equal(await statuses(), before + 1);
  });
});

test('an opening\'s reads share one budget: with its files and Claude\'s report both held, it waits the budget once and warns once', { timeout: 30_000 }, async (t) => {
  const reads = gate(true);
  t.after(async () => reads.release());
  const { instance, directory, diagnostics } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 1_500 } }, reads);
  // The project's settings, which only the opening reads (the instance's own reads are of the home's).
  const project = join(directory, 'project');
  await mkdir(project, { recursive: true });
  await withSlowSettings(join(project, '.claude', 'settings.json'), async () => {
    const started = Date.now();
    const { session } = await openTestSession(instance, project);
    const waited = Date.now() - started;
    // One budget, with room for a loaded machine; a budget per read would take twice it.
    assert.ok(waited >= 1_400 && waited < 2_600, `the opening waited ${waited} ms for a 1,500 ms budget`);
    assert.equal(reasons(diagnostics).filter((reason) => reason === UNSETTLED).length, 1, 'one warning for the opening');
    await session.close({ reason: 'shutdown' });
  });
});

test('a turn start makes its own read under its own budget, never joining another: its prompt waits the budget, with a warning after its turn starts', { timeout: 30_000 }, async (t) => {
  const reads = gate(true);
  t.after(async () => reads.release());
  const { sdk, instance, directory } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 300 } }, reads);
  const { session } = await openTestSession(instance, directory);
  const asked = Date.now();
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-own'), interactionMode: 'default', parts: TEXT });
  const events: AgentEvent[] = [];
  const reading = (async () => { for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event); })();
  await until(() => sdk.received.userMessages.length === 1);
  assert.ok(Date.now() - asked >= 280, 'the turn waited for its own read until its budget');
  await reading;
  assert.deepEqual(events.slice(0, 2).map(code), ['turn.started', UNSETTLED]);
  await session.close({ reason: 'shutdown' });
});

test('a turn\'s prompt is written after Claude\'s report is read, and at the bound it goes on with a warning after its turn starts', { timeout: 30_000 }, async (t) => {
  for (const answered of [true, false]) {
    const reads = gate();
    t.after(async () => reads.release());
    const { sdk, instance, directory } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 400 } }, reads);
    const { session } = await openTestSession(instance, directory);
    reads.arm();
    const asked = Date.now();
    const execution = session.startTurn({ turnId: parseAgentTurnId('turn-read'), interactionMode: 'default', parts: TEXT });
    const events: AgentEvent[] = [];
    const reading = (async () => { for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event); })();
    await delay(150);
    assert.equal(sdk.received.userMessages.length, 0, 'the prompt waits for the read');
    if (answered) reads.release();
    await until(() => sdk.received.userMessages.length === 1);
    const written = Date.now() - asked;
    await reading;
    assert.ok(answered ? written < 380 : written >= 380, `written at ${written} ms`);
    assert.equal(events.some((event) => code(event) === UNSETTLED), !answered);
    if (!answered) assert.deepEqual(events.slice(0, 2).map(code), ['turn.started', UNSETTLED]);
    await session.close({ reason: 'shutdown' });
  }
});

