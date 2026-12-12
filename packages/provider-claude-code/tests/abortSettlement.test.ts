// ------------------------------------------------------------------------------------------------
//                abortSettlement.test.ts - Abort and close settle without Claude Code's replies (D47, checklist 5)
// ------------------------------------------------------------------------------------------------
// The real SDK launches a scripted `claude` that never answers one control request. An aborted opening
// waiting for its permission mode, a close whose interrupt Claude never acknowledges, and the sole
// catalog caller aborting a discovery that never initializes each settle promptly, and Claude Code's
// process has ended by the time they do.

import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable, type ScriptedClaudeCodeExecutableBehavior } from '@agen-ai/provider-claude-code/testing';

type ScriptedClaudeCodePeer = NonNullable<ScriptedClaudeCodeExecutableBehavior['peer']>;

import { sessionConfiguration, temporaryDirectory } from './support/harness.js';
import { readTraffic } from './support/realPeer.js';

const INITIALIZE = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-initialize-0', response: {
  commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {},
  current_permission_mode: 'default', claude_code_version: '2.1.328' } } };
/** A request of `subtype` the peer holds forever: its `respond` step waits behind a prompt that never comes. */
const withholding = (subtype: string, before: ScriptedClaudeCodePeer['steps'] = []): ScriptedClaudeCodePeer => ({
  steps: [...before, { awaitUser: null }, { respond: subtype }], responses: { initialize: [INITIALIZE] },
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** `direct` materializes the driver without the registry, whose disposal also aborts each configuration call's own signal. */
async function setup(t: Parameters<typeof temporaryDirectory>[0], peer: ScriptedClaudeCodePeer, options: Partial<ClaudeCodeProviderOptions> = {},
  direct = false) {
  const directory = await temporaryDirectory(t);
  const executable = await writeScriptedClaudeCodeExecutable(directory, { peer });
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: executable.path,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment }, ...options });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-abort'), driverConfiguration: {} };
  const pids = async () => [...new Set((await readTraffic<{ pid: number }>(executable.traffic)).map((entry) => entry.pid))];
  if (direct) {
    const instance = await driver.materialize(definition);
    t.after(async () => { await instance.dispose(); });
    return { instance, directory, pids };
  }
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  return { instance: registry.requireInstance(definition.instanceId), directory, pids };
}

const settlesWithin = async <Result>(ms: number, work: Result | Promise<Result>) => {
  const started = Date.now();
  const outcome = await Promise.race([Promise.resolve(work).then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'pending'>((resolve) => setTimeout(resolve, ms, 'pending'))]);
  return { outcome, elapsed: Date.now() - started };
};

test('an opening aborted while Claude withholds its permission-mode reply rejects after Claude Code has ended', { timeout: 30_000 }, async (t) => {
  const { instance, directory, pids } = await setup(t, withholding('set_permission_mode'));
  const controller = new AbortController();
  const opening = instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-abort-open'), workingDirectory: directory, signal: controller.signal, onBindingCreated: () => undefined,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-abort-1'), catalogRevision: 1, selections: [
      { key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } }] },
  } as never);
  while ((await pids()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 300));
  controller.abort(new Error('the application canceled the opening'));
  const { outcome } = await settlesWithin(5_000, opening);
  assert.equal(outcome, 'rejected');
  assert.deepEqual((await pids()).filter(alive), [], 'no Claude Code process outlives the opening');
});

test('close settles within its interrupt grace though Claude never acknowledges the interrupt', { timeout: 30_000 }, async (t) => {
  const { instance, directory, pids } = await setup(t, withholding('interrupt', [{ awaitUser: 'prompt-1' }]), { limits: { interruptGraceMs: 150 } });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-abort-close'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined } as never);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  await reader.next();
  const { outcome, elapsed } = await settlesWithin(2_000, session.close({ reason: 'shutdown' }));
  assert.equal(outcome, 'resolved', `close settled in ${elapsed} ms`);
  // Close returned within its deadline; Claude Code's own shutdown goes on with its normal grace, and it ends.
  for (const deadline = Date.now() + 10_000; (await pids()).some(alive) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual((await pids()).filter(alive), []);
});

test('an aborted catalog settles promptly and disposal owns the discovery process', { timeout: 30_000 }, async (t) => {
  const { instance, pids } = await setup(t, withholding('initialize'));
  const controller = new AbortController();
  let providerSettled!: () => void;
  const settled = new Promise<void>((resolve) => { providerSettled = resolve; });
  const reading = instance.configuration!.listConfiguration({ signal: controller.signal, onProviderSettled: providerSettled } as never);
  while ((await pids()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort(new Error('the application stopped waiting'));
  assert.equal((await settlesWithin(5_000, Promise.resolve(reading))).outcome, 'rejected');
  assert.equal((await settlesWithin(5_000, settled)).outcome, 'resolved');
  await instance.dispose();
  assert.deepEqual((await pids()).filter(alive), [], 'disposal reaped the discovery process');
});

// The instance's abort ends every native read: disposal never waits out a read's own timeout, and the read's process ends with it.
test('disposal ends a catalog read still in flight, and its process, well before the read\'s own timeout', { timeout: 30_000 }, async (t) => {
  const { instance, pids } = await setup(t, withholding('initialize'), {}, true);
  const reading = Promise.resolve(instance.configuration!.listConfiguration()).catch(() => 'rejected');
  while ((await pids()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await settlesWithin(5_000, instance.dispose())).outcome, 'resolved');
  assert.equal(await reading, 'rejected');
  assert.deepEqual((await pids()).filter(alive), [], 'disposal ended the read\'s Claude Code');
});

test('the sole catalog caller\'s abort ends the discovery process before any disposal', { timeout: 30_000 }, async (t) => {
  const { instance, pids } = await setup(t, withholding('initialize'));
  const controller = new AbortController();
  const reading = Promise.resolve(instance.configuration!.listConfiguration({ signal: controller.signal } as never)).catch(() => 'rejected');
  while ((await pids()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort(new Error('the application stopped waiting'));
  assert.equal(await reading, 'rejected');
  for (const deadline = Date.now() + 10_000; (await pids()).some(alive) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual((await pids()).filter(alive), [], 'the discovery process ended once its only caller left, with no disposal');
});
