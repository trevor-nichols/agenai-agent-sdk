// ------------------------------------------------------------------------------------------------
//                installedCodexDisposal.test.ts - The installed Codex: disposal stops every process at once, a close registered during it reopens, and a receipt in grace settles the restore (AGEN_AI_CODEX_SCHEMA=1) - Dependencies: installedCodex, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import type { CodexSettingsOutcome } from '../src/node/session/nativeSettings.js';
import { createCodexSessionOwner } from '../src/node/session/sessionOwner.js';
import { restoreCodexSessionSettings, type CodexRestoreReceipt } from '../src/node/session/settingsRestore.js';
import { createScriptedCodexAppServerTransport } from '../src/node/transport.js';
import type { CodexNativeSessionResources } from '../src/node/turn/contracts.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { installedCodexHome, spawnInstalledCodex, writeInstalledCodexConfig } from './support/installedCodex.js';
import { notRestored } from './support/movedSession.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const skip = process.env.AGEN_AI_CODEX_SCHEMA === '1' ? false : 'set AGEN_AI_CODEX_SCHEMA=1 to run the installed Codex';
/** A model provider at a closed local port: a turn starts, and reaches nothing. */
const OFFLINE = String.raw`model_provider = "lifecycle-fixture"
[model_providers.lifecycle-fixture]
name = "Lifecycle fixture"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`;

type Child = { readonly child: ChildProcessWithoutNullStreams; readonly exited: Promise<void>; sawExit: boolean };
const launched = (children: Child[], child: ChildProcessWithoutNullStreams) => {
  const entry: Child = { child, exited: new Promise((resolve) => { child.once('exit', () => { entry.sawExit = true; resolve(); }); }), sawExit: false };
  children.push(entry);
  return { process: child } as unknown as ScriptedCodexProcess;
};
const reap = async (children: readonly Child[]) => {
  for (const { child, sawExit } of children) if (!sawExit) child.kill('SIGKILL');
  await Promise.all(children.map(({ exited }) => exited));
};

test('the installed Codex of a session no close holds exits before disposal returns, whatever another close waits on', { skip }, async () => {
  const scope = await installedCodexHome('codex-native-dispose-');
  await writeInstalledCodexConfig(scope.codexHome, 'approval_policy = "on-request"\n');
  const releaseStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const children: Child[] = [];
  const harness = await materializeProbedCodexInstance({
    session: (cwd) => launched(children, spawnInstalledCodex(['app-server', '--listen', 'stdio://'], { ...scope, cwd })),
    options: {
      limits: { requestTimeoutMs: 500, terminationGracePeriodMs: 200, terminationKillWaitMs: 150 },
      async sessionHome({ sessionId }) {
        return { path: scope.codexHome, async release() { if (sessionId === 'held-native') { releaseStarted.resolve(); await release.promise; } } };
      },
    },
  });
  try {
    const open = (id: string) => harness.adapter.createSession({ sessionId: parseAgentSessionId(id), workingDirectory: harness.workingDirectory,
      configuration: codexTestConfiguration(id), onBindingCreated() {} });
    const held = await open('held-native');
    await open('independent-native');
    const closing = Promise.resolve(held.close({ reason: 'other' }));
    await settleWithin(releaseStarted.promise, 'the held home release');
    const disposed = Promise.resolve(harness.instance.dispose()).then(() => 'disposed');
    assert.equal(await Promise.race([disposed, delay(2400, 'pending')]), 'disposed');
    assert.deepEqual(children.map(({ sawExit }) => sawExit), [true, true]);
    await closing;
  } finally {
    release.resolve();
    try { await harness.dispose(); } finally { await reap(children); await scope.dispose(); }
  }
});

test('a close the application starts from the installed Codex stdin shutdown during disposal restores through a process of its own', { skip }, async () => {
  const scope = await installedCodexHome('codex-native-reopen-');
  await writeInstalledCodexConfig(scope.codexHome, `approval_policy = "on-request"\n${OFFLINE}`);
  const children: Child[] = [];
  const reasons: string[] = [];
  const seen: { method?: string; params?: { approvalPolicy?: string } }[] = [];
  const started = Promise.withResolvers<void>();
  const harness = await materializeProbedCodexInstance({
    session(cwd) {
      const child = spawnInstalledCodex(['app-server', '--listen', 'stdio://'], { ...scope, cwd });
      createInterface({ input: child.stdout }).on('line', (line) => { if (JSON.parse(line).method === 'turn/started') started.resolve(); });
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((data: string, ...args: unknown[]) => { seen.push(JSON.parse(data)); return Reflect.apply(write, child.stdin, [data, ...args]); }) as typeof child.stdin.write;
      return launched(children, child);
    },
    options: { limits: { requestTimeoutMs: 700, terminationGracePeriodMs: 200, terminationKillWaitMs: 100 },
      onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode), sessionHome: async () => ({ path: scope.codexHome, release: async () => {} }) },
  });
  try {
    const session = await harness.adapter.createSession({ sessionId: parseAgentSessionId('native-late-close'), workingDirectory: harness.workingDirectory,
      configuration: codexTestConfiguration('native-late-close', { approval_policy: 'codex-default' }), onBindingCreated() {} });
    await applySelection(session, 'approval_policy', 'never');
    const turn = session.startTurn({ turnId: parseAgentTurnId('native-move'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] });
    const consuming = Array.fromAsync(turn.outputs);
    void consuming.catch(() => undefined);
    await settleWithin(started.promise, 'the offline turn to start');
    assert.equal(session.interruption.kind, 'supported');
    await settleWithin(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }), 'the interruption');
    await settleWithin(consuming, 'the turn');
    const closing = Promise.withResolvers<void>();
    children[0]!.child.stdin.once('finish', () => { Promise.resolve(session.close({ reason: 'other' })).then(() => closing.resolve(), closing.reject); });
    await settleWithin(Promise.all([harness.instance.dispose(), closing.promise]), 'the disposal and the close');
    assert.deepEqual({ children: children.length, notRestored: notRestored(reasons),
      restored: seen.some((frame) => frame.method === 'thread/settings/update' && frame.params?.approvalPolicy === 'on-request') },
    { children: 2, notRestored: 0, restored: true });
  } finally {
    try { await harness.dispose(); } finally { await reap(children); await scope.dispose(); }
  }
});

test("the installed Codex's acceptance of a restore, arriving in the shutdown grace, settles it as accepted", { skip }, async () => {
  const scope = await installedCodexHome('codex-native-receipt-');
  await writeInstalledCodexConfig(scope.codexHome, 'approval_policy = "on-request"\n');
  const child = spawnInstalledCodex(['app-server', '--listen', 'stdio://'], { ...scope, cwd: scope.work });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  const base = createScriptedCodexAppServerTransport();
  const shutdownEntered = Promise.withResolvers<void>();
  const allowShutdown = Promise.withResolvers<void>();
  const nativeReceipt = Promise.withResolvers<CodexAppServerInboundMessage>();
  let hold = false;
  let heldId: CodexJsonRpcId | undefined;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as CodexAppServerInboundMessage;
    if ('id' in message && message.id === heldId) nativeReceipt.resolve(message);
    else base.push(message);
  });
  const client = new CodexAppServerClient({ transport: { ...base,
    async send(message) {
      if (hold && 'method' in message && message.method === 'thread/settings/update' && 'id' in message) heldId = message.id;
      await new Promise<void>((resolve, reject) => { child.stdin.write(`${JSON.stringify(message)}\n`, (error) => { if (error) reject(error); else resolve(); }); });
    },
    async close() { shutdownEntered.resolve(); await allowShutdown.promise; child.stdin.end(); await exited; await base.close(); },
  } });
  try {
    await settleWithin(client.initialize(), 'the handshake');
    const started = await settleWithin(client.startThread({ cwd: scope.work }), 'the thread') as { thread: { id: string } };
    await settleWithin(client.updateThreadSettings({ threadId: started.thread.id, approvalPolicy: 'never' }), 'the settings change');
    const outcomes: CodexSettingsOutcome[] = [];
    const resources = { client, threadId: started.thread.id, observations: { owner: createCodexSessionOwner(), settings: {
      async restoration() { return { params: { approvalPolicy: 'on-request' }, unrestorable: [], settle: (value: CodexSettingsOutcome) => outcomes.push(value) }; },
      collaboration: { keepsPlan: () => false },
    } } } as unknown as CodexNativeSessionResources;
    const deadline = new AbortController();
    let receipt: CodexRestoreReceipt | undefined;
    hold = true;
    const seal = client.sealForClose(async () => { receipt = await restoreCodexSessionSettings(resources, deadline.signal); });
    const answer = await settleWithin(nativeReceipt.promise, "Codex's held answer");
    assert.ok('result' in answer);
    deadline.abort(new Error('expired'));
    await settleWithin(seal, 'the seal after the deadline');
    assert.equal(receipt?.state(), 'unconfirmed');
    const closing = client.close();
    try {
      await settleWithin(shutdownEntered.promise, 'the shutdown grace');
      base.push(answer);
      assert.equal(await settleWithin(receipt!.settled, 'the receipt'), 'restored');
      assert.deepEqual({ outcomes, state: receipt!.state() }, { outcomes: ['accepted'], state: 'restored' });
    } finally { allowShutdown.resolve(); await closing; }
  } finally {
    allowShutdown.resolve();
    try { await settleWithin(client.close(), 'the exit', 3000); } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await scope.dispose();
    }
  }
});
