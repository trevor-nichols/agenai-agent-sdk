// ------------------------------------------------------------------------------------------------
//                learningControls.test.ts - Nothing published waits for a read, and no control does
// ------------------------------------------------------------------------------------------------
// A turn canceled while its prompt waits for the read writes nothing to Claude; an interrupt, a permission answer and
// Claude's own withdrawal of a prompt go through at once; a value learned after a stream opened is matched from then on;
// configuration FIFOs hold no thread; and a turn's unsettled warning comes before the output held from between turns
// (tests/learningReads.test.ts holds the reads before each native step).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId, type AgentEvent, type AgentRequest } from '@agen-ai/agent-protocol';

import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { gate, TEXT, UNSETTLED, until } from './support/learning.js';
import { backgroundAgent } from './support/recordings.js';
import { code, PLACEHOLDER, reasons, reloadingBeforePrompt, withdrawnDuringRead } from './support/learningTurns.js';

test('a turn canceled while its prompt waits for the read writes nothing to Claude: an interrupt ends it canceled, an abort at once', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  const { sdk, instance, directory } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 } }, reads);
  const { session } = await openTestSession(instance, directory);
  reads.arm();
  const turnId = parseAgentTurnId('turn-interrupted');
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: TEXT });
  const events: AgentEvent[] = [];
  const reading = (async () => { for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event); })();
  await delay(100);
  assert.equal(session.interruption.kind, 'supported');
  const asked = Date.now();
  const result = await session.interruption.interruptTurn({ turnId, reason: 'user_requested' });
  await reading;
  assert.ok(Date.now() - asked < 2_000, 'the interrupt never waited for the read');
  assert.equal(result.status, 'completed');
  assert.deepEqual(events.map(code), ['turn.started', 'turn.completed']);
  assert.equal((events.at(-1) as Extract<AgentEvent, { type: 'turn.completed' }>).payload.outcome, 'canceled');
  const controller = new AbortController();
  const aborted = session.startTurn({ turnId: parseAgentTurnId('turn-aborted'), interactionMode: 'default', parts: TEXT, signal: controller.signal });
  const ended = (async () => { try { for await (const _ of aborted.outputs) { /* read to its end */ } } catch { /* an aborted turn rejects */ } })();
  await delay(100);
  controller.abort();
  assert.equal(await Promise.race([ended.then(() => 'ended'), delay(2_000).then(() => 'waiting')]), 'ended');
  assert.equal(sdk.received.userMessages.length, 0, 'nothing reached Claude');
  assert.ok(!sdk.received.controls.some((control) => control.action === 'interrupt'), 'Claude was sent no interrupt for a prompt it never got');
  await session.close({ reason: 'shutdown' });
});

test('with Claude\'s report read pending, an interrupt and a permission answer reach Claude at once', { timeout: 30_000 }, async (t) => {
  for (const scenario of ['interrupt', 'permission'] as const) {
    const reads = gate(true);
    t.after(async () => reads.release());
    const { sdk, instance, directory } = await openTestInstance(t, [scenario === 'interrupt' ? 'interrupt' : reloadingBeforePrompt()],
      { limits: { credentialReadMs: 200 } }, reads);
    const { session } = await openTestSession(instance, directory);
    const turnId = parseAgentTurnId(`turn-${scenario}`);
    const execution = session.startTurn({ turnId, interactionMode: 'default', parts: TEXT });
    const outputs = execution.outputs[Symbol.asyncIterator]();
    let request: AgentRequest | undefined;
    while (!request) {
      const next = await outputs.next();
      assert.ok(!next.done, 'the prompt opens');
      if (next.value.kind === 'event' && next.value.event.type === 'request.opened') request = next.value.event.payload.request;
    }
    const asked = Date.now();
    if (scenario === 'interrupt') {
      Promise.resolve(session.interruption.kind === 'supported' && session.interruption.interruptTurn({ turnId, reason: 'user_requested' })).catch(() => undefined);
      await until(() => sdk.received.controls.some((control) => control.action === 'interrupt'), 1_000);
    } else {
      void execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId, disposition: 'selected',
        optionId: (request as Extract<AgentRequest, { requestKind: 'approval' }>).options[0]!.optionId } });
      await until(() => sdk.received.permissionReplies.length === 1, 1_000);
    }
    assert.ok(Date.now() - asked < 1_000, `the ${scenario} reached Claude while its report read was pending`);
    void (async () => { for (let next = await outputs.next(); !next.done; next = await outputs.next()) { /* drain */ } })().catch(() => undefined);
    reads.release();
    await session.close({ reason: 'shutdown' });
  }
});

test('Claude withdraws a prompt while its report read is pending: arrival goes on past the output bound, and a later answer is refused before Claude is sent anything', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  const { sdk, instance, directory } = await openTestInstance(t, [withdrawnDuringRead()], { limits: { outputCapacity: 4, idleCapacity: 4, credentialReadMs: 10_000 } }, reads);
  const { session } = await openTestSession(instance, directory);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-withdrawn'), interactionMode: 'default', parts: TEXT });
  const outputs = execution.outputs[Symbol.asyncIterator]();
  let request: AgentRequest | undefined;
  while (!request) {
    const next = await outputs.next();
    assert.ok(!next.done, 'the prompt opens');
    if (next.value.kind === 'event' && next.value.event.type === 'request.opened') request = next.value.event.payload.request;
  }
  // From here the read Claude's reload starts stays pending.
  reads.arm();
  assert.equal(session.configuration.kind, 'selectable');
  const catalog = await session.configuration.listConfiguration();
  const mode = catalog.fields.find((field) => field.key === 'permission_mode' || field.key === 'permissionMode')!;
  assert.ok(mode?.fieldKind === 'single_select', JSON.stringify(catalog.fields.map((field) => field.key)));
  const choice = mode.options.find((option) => option.optionId !== mode.currentValue && option.optionId !== 'claude-default')!;
  Promise.resolve(session.configuration.applyConfigurationSelection({ selection: { key: mode.key, expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: mode.revision, value: { fieldKind: 'single_select', optionId: choice.optionId } } })).catch(() => undefined);
  await until(() => sdk.received.permissionReplies.length === 1);
  assert.deepEqual(sdk.received.permissionReplies, [null], 'Claude withdrew it: the SDK writes nothing for it');
  const answered = execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId, disposition: 'selected',
    optionId: (request as Extract<AgentRequest, { requestKind: 'approval' }>).options[0]!.optionId } });
  const result = await Promise.resolve(answered).then((value) => value, (error: unknown) => ({ status: 'refused', error }));
  assert.notEqual((result as { status?: string }).status, 'delivered', JSON.stringify(result));
  assert.deepEqual(sdk.received.permissionReplies, [null], 'the late answer reached nothing of Claude\'s');
  const after: AgentEvent[] = [];
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) if (next.value.kind === 'event') after.push(next.value.event);
  assert.ok(after.some((event) => event.type === 'request.unavailable'));
  assert.equal(after.filter((event) => code(event) === 'claude_code_informational').length, 30);
  assert.ok(after.some((event) => event.type === 'collaboration.updated'));
  assert.equal(after.at(-1)?.type, 'turn.completed');
  await session.close({ reason: 'shutdown' });
});

test('a value learned after a stream opened is matched over every byte from then on: a credential across later chunks is replaced whole', () => {
  const secret = 'FAKE-stderr-credential-0001';
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const written: string[] = [];
  const stderr = guard.protectStderr((chunk) => written.push(Buffer.from(chunk).toString('utf8')));
  stderr.write(Buffer.from('error: '));
  guard.learn([claudeCodeDeclaredSecret(secret)]);
  stderr.write(Buffer.from(`key ${secret.slice(0, 13)}`));
  stderr.write(Buffer.from(`${secret.slice(13)} rejected\n`));
  stderr.finish();
  assert.equal(written.join(''), `error: key ${PLACEHOLDER} rejected\n`);
});

test('configuration files that are FIFOs are unreadable at once and hold no thread: the host\'s own file reads go on', { timeout: 30_000 }, async (t) => {
  // Registered before the instance, so it runs before the throwaway directory goes: a reader left blocked in open() (the defect) is
  // woken so the process can exit. With none, the writer finds no reader (ENXIO); anything else fails loudly.
  const fifos: string[] = [];
  t.after(async () => {
    for (const fifo of fifos) {
      try {
        const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
        writeSync(writer, '{}');
        closeSync(writer);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
      }
      await rm(fifo, { force: true });
    }
  });
  // A budget no load reaches: only an unreadable file, never a slow read, makes this read unfinished.
  const { instance, directory, diagnostics } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 10_000 } });
  await mkdir(join(directory, '.claude'), { recursive: true });
  // Four FIFOs: blocking opens of them would hold all four threads of libuv's default pool.
  fifos.push(...['.claude/settings.json', '.claude/.claude.json', '.claude/settings.local.json', '.mcp.json'].map((path) => join(directory, path)));
  for (const fifo of fifos) execFileSync('mkfifo', [fifo]);
  const { session } = await openTestSession(instance, directory);
  await writeFile(join(directory, 'probe.txt'), 'ordinary');
  const read = await Promise.race([readFile(join(directory, 'probe.txt'), 'utf8'), delay(2_000).then(() => 'stalled')]);
  assert.equal(read, 'ordinary', 'a file read in the host process is not held behind the FIFOs');
  assert.ok(reasons(diagnostics).includes(UNSETTLED), 'each FIFO is unreadable, so the read is unfinished');
  await session.close({ reason: 'shutdown' });
  await delay(200);
  const waiting = process.getActiveResourcesInfo().filter((name) => name.startsWith('FSReq'));
  assert.deepEqual(waiting, [], 'no file request is left waiting on a FIFO');
});

test('a turn\'s unsettled warning comes before the output held from between turns', { timeout: 30_000 }, async (t) => {
  const reads = gate();
  t.after(async () => reads.release());
  const held = [{ subtype: 'informational', content: 'held between turns', uuid: '00000000-0000-4000-8000-000000000901' }];
  const { instance, directory } = await openTestInstance(t, [backgroundAgent(held, 'local_agent', [{ subtype: 'informational', content: 'second turn' }])],
    { limits: { credentialReadMs: 200 } }, reads);
  const { session } = await openTestSession(instance, directory);
  await runTestTurn(session as never, 'Start a background check.', () => undefined);
  reads.arm();
  const second = await runTestTurn(session as never, 'Next.', () => undefined, 'second');
  const warning = second.events.findIndex((event) => code(event) === UNSETTLED);
  const releasedHeld = second.events.findIndex((event) => JSON.stringify(event.payload).includes('held between turns'));
  assert.ok(warning > 0 && releasedHeld > warning, `the warning (${warning}) precedes the held output (${releasedHeld})`);
  await session.close({ reason: 'shutdown' });
});
