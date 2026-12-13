// ------------------------------------------------------------------------------------------------
//                closeCensus.test.ts - The close census starts at the exported entry points, reaches every wrapper's waits beneath them, and finds Codex's waits behind its race - Dependencies: closeCensus
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';

import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexClientResources } from '../src/node/session/clients.js';
import type { CodexAppServerTransport } from '../src/node/transport.js';
import { closeCensus, registersAbortListener, type CloseCensusKind } from './support/closeCensus.js';
import { movedSession } from './support/movedSession.js';
import { settleWithin } from './support/providerExecutionReader.js';

const RUNTIME = fileURLToPath(new URL('../../agent-runtime/', import.meta.url));

const census = closeCensus();
const CODEX_ROOTS = census.roots.filter((root) => root.includes(' provider-codex/'));
const found = (root: string, kind: CloseCensusKind, within: string, text: RegExp) =>
  census.entries.some((entry) => entry.roots.includes(root) && entry.kind === kind && entry.within === within && text.test(entry.text));

test('the census starts at each exported close and dispose, the runtime wrappers above Codex included', () => {
  assert.deepEqual(census.roots.map((root) => root.replace(/:\d+$/u, '')).sort(), [
    'AgentProviderRegistry.dispose agent-runtime/src/providerInstanceRegistry.ts',
    'AgentProviderSession.close agent-runtime/src/sessionValidation.ts',
    'AgentProviderSession.close provider-codex/src/node/providerSession.ts',
    'MaterializedAgentProviderInstance.dispose agent-runtime/src/registryInstances.ts',
    'MaterializedAgentProviderInstance.dispose provider-codex/src/node/driver.ts',
  ]);
});

test("every entry point reaches the transport wrapper's shutdown and its session home's release, and each close the actual spawn", () => {
  for (const root of census.roots) {
    assert.ok(found(root, 'await', 'createCodexTransportFactory.close', /^transport\.close\(\)$/u), `${root}: the process's shutdown`);
    assert.ok(found(root, 'unresolved', 'createCodexTransportFactory.close', /^ownedHome\.release\(\) -> provider-codex:CodexSessionHome\.release$/u),
      `${root}: the application's home release`);
    if (root.startsWith('AgentProviderSession.close')) {
      assert.ok(found(root, 'acquisition', 'createCodexAppServerProcessTransport', /^\(options\.spawner \?\? defaultCodexProcessSpawner\)\(/u), `${root}: the spawn`);
    }
  }
  const validatedClose = census.roots.find((root) => root.includes('agent-runtime/src/sessionValidation.ts'))!;
  assert.ok(found(validatedClose, 'await', 'validateAgentProviderSession.closeOwned.cleanup', /joinOperations\(\)$/u), "the runtime's post-close join");
});

test("Codex's exported close and dispose wait on nothing themselves: each enters the runtime's shared step, and every wait lies beneath it", () => {
  assert.equal(CODEX_ROOTS.length, 2);
  const waits = census.entries.filter((entry) => entry.kind === 'await' && entry.file.startsWith('provider-codex/')
    && ['createCodexProviderSession.session.close', 'createCodexInstance.dispose'].includes(entry.within));
  assert.deepEqual(waits.map((entry) => `${entry.within}: ${entry.text}`), []);
  const [close, dispose] = [CODEX_ROOTS.find((root) => root.startsWith('AgentProviderSession'))!, CODEX_ROOTS.find((root) => root.startsWith('Materialized'))!];
  assert.ok(found(close, 'step', 'createCodexSessionOwner.close.returned', /^enterCleanupAttempt\(slot, /u));
  assert.ok(found(dispose, 'step', 'createCodexInstance.dispose.cleanup', /^enterCleanupAttempt\(disposal, /u));
});

test("the validated close's join of its operations reaches each one's work: the catalog read, the race on the session's stop and the provider's invocation", () => {
  const validatedClose = census.roots.find((root) => root.includes('agent-runtime/src/sessionValidation.ts'))!;
  assert.ok(found(validatedClose, 'await', 'validateAgentProviderSession.operations.invokeOperation.catalog', /^declaredOperations\.listOperations\(/u));
  // The race on the session's stop, found by what it does: its listener on the stop's signal.
  assert.ok(found(validatedClose, 'abort', 'untilStopped', /^signal\.addEventListener\("abort", /u));
  assert.ok(found(validatedClose, 'await', 'createCodexProviderSession.session.operations.invokeOperation.run.state', /^lifecycle\.ensureStarted\(/u));
});

test("every join the census follows is one the code holds: its tracker writes a collection the join awaits", () => {
  assert.deepEqual(census.joins.map(({ tracker, join, holds, awaited }) => `${tracker} → ${join}: ${holds ? awaited.join(', ') : 'not awaited'}`), [
    'trackOperation → joinOperations: operations',
    'joinClose → disposeClients: closes',
  ]);
});

test("the runtime's close and disposals each enter the shared step, which arms their deadline and returns at it, proved on the runtime's own sources", () => {
  const runtime = (path: string) => census.roots.find((root) => root.includes(`agent-runtime/src/${path}`))!;
  assert.ok(found(runtime('sessionValidation.ts'), 'step', 'validateAgentProviderSession.closeOwned', /^enterCleanupAttempt\(closeAttempt, /u), 'the validated close');
  assert.ok(found(runtime('sessionValidation.ts'), 'step', 'SessionInteractionOwner.close', /^enterCleanupAttempt\(this\.cleanupAttempt, /u), "the interaction owner's close");
  for (const root of [runtime('registryInstances.ts'), runtime('providerInstanceRegistry.ts')]) {
    assert.ok(found(root, 'step', 'createAgentCleanupAttempts', /^enterCleanupAttempt\(slot, /u), `${root}: an instance's disposal`);
  }
  assert.ok(found(runtime('providerInstanceRegistry.ts'), 'step', 'createAgentProviderRegistry.dispose', /^enterCleanupAttempt\(registryDisposal, /u), "the registry's own");
  // Codex's tests load the built runtime, so the runtime's proofs run on its sources: a deadline disabled there fails here.
  // A runner of its own, not a child reporting to this one.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const proofs = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=4', '--test-reporter=spec', 'tests/cleanupDeadlines.test.ts', 'tests/cleanupEntryOrder.test.ts'],
    { cwd: RUNTIME, encoding: 'utf8', env, timeout: 100_000 });
  assert.match(proofs.stdout, /ℹ pass 6\n/u, `${proofs.stdout}${proofs.stderr}`);
  assert.equal(proofs.status, 0, `${proofs.stdout}${proofs.stderr}`);
});

// ------------------------------------------------------------------------------------------------
//                Each Codex wait the census follows, proved by its behaviour
// ------------------------------------------------------------------------------------------------

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const transport = (close: () => Promise<void>, extra: Partial<CodexAppServerTransport> = {}): CodexAppServerTransport => ({
  send: async () => {},
  receive: (signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
  close, ...extra,
});

test('a disposal joins a client still under construction, and stops it once it is built', async () => {
  const built = Promise.withResolvers<void>();
  let stopped = false;
  const clients = createCodexClientResources({ instanceId: parseAgentInstanceId('census-construction'), now: () => new Date(0),
    clientInfo: { name: 'census', version: '0.0.0' }, homes: { sessionBinding: () => undefined },
    transportFactory: async () => { await built.promise; return transport(async () => { stopped = true; }); },
  } as unknown as Parameters<typeof createCodexClientResources>[0]);
  const constructing = clients.createLoginClient('census', new AbortController().signal).catch(() => undefined);
  await turn();
  let disposed = false;
  const disposal = clients.dispose().finally(() => { disposed = true; });
  await turn();
  await turn();
  const beforeBuilt = disposed;
  built.resolve();
  await Promise.all([constructing, disposal]);
  assert.deepEqual({ beforeBuilt, stopped }, { beforeBuilt: false, stopped: true });
});

test("the close's seal routes what stdout accepted after an earlier drain's cutoff, once that drain ends", async () => {
  const accepted: CodexAppServerInboundMessage[] = [];
  const gate = Promise.withResolvers<void>();
  const client = new CodexAppServerClient({ clientName: 'census', clientVersion: '0.0.0', now: () => new Date(0), transport: transport(async () => {}, {
    receive: (signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => { void gate.promise.then(() => reject(signal.reason)); }, { once: true })),
    takeAcceptedMessage: () => accepted.shift(),
  }) });
  const delta = (text: string) => ({ method: 'item/agentMessage/delta', params: { threadId: 'census', turnId: 'census', itemId: 'census', delta: text } }) as CodexAppServerInboundMessage;
  const read = client.readMessage();
  accepted.push(delta('before the cutoff'));
  const earlier = client.drainAcceptedMessages();
  accepted.push(delta('after the cutoff'));
  const sealing = client.sealForClose();
  gate.resolve();
  await Promise.all([earlier, sealing]);
  const text = (message: CodexAppServerInboundMessage | undefined) => (message as { params?: { delta?: string } } | undefined)?.params?.delta;
  const routed = client.findPendingMessage((message) => text(message) === 'after the cutoff');
  assert.deepEqual({ read: text(await read), routed: text(routed) }, { read: 'before the cutoff', routed: 'after the cutoff' });
  await client.close();
});

test("a session's close waits for its process's home release: held, the close owes it; released, the next close completes", async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-census-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  const { session } = await movedSession(t, 300, undefined, { async sessionHome() {
    return { path: home, async release() { await held.promise; } };
  } });
  const first = await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close');
  held.resolve();
  const second = await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the second close');
  assert.deepEqual({ first: first?.kind, second }, { first: 'cleanup_owed', second: undefined });
});

test("no cleanup owner, the runtime's or Codex's, times anything or runs an abort listener outside the shared step", () => {
  // Read by data flow: what runs inside the step is what is handed to it; each owner's own code is the rest, and holds no
  // timer, race or abort however a helper is named, since the census follows every call down to the primitive.
  const outside = closeCensus({ outsideCleanupAttempts: true }).entries.filter((entry) => ['timer', 'race', 'abort'].includes(entry.kind));
  // A caller's own wait listens for that caller's abort and ends only that wait; it never times or races the cleanup.
  const callerWaits = new Set(['waitForCodexCaller', 'createCodexCallWaiters.join', 'waitForCloseCaller', 'waitForCloseCaller.leave']);
  const cleanupTiming = outside.filter((entry) => entry.kind !== 'abort' || !callerWaits.has(entry.within));
  assert.deepEqual(cleanupTiming.map((entry) => `${entry.kind} ${entry.file}:${entry.line} ${entry.within}: ${entry.text}`), []);
});

test("each disposal reaches every session close registered with it, and the close leaves its receipt's settlement in the background", () => {
  const disposals = census.roots.filter((root) => root.includes('.dispose '));
  assert.equal(disposals.length, 3);
  for (const root of disposals) {
    // Only the close's registration (`joinClose`) links the disposal's join to it: the application calls the close.
    assert.ok(found(root, 'step', 'createCodexSessionOwner.close.returned', /^enterCleanupAttempt\(/u), `${root}: the registered close's own step`);
    assert.ok(found(root, 'background', 'settleCodexSessionClose', /^restored\.settled\.then\(/u), `${root}: the receipt's settlement`);
  }
  const close = CODEX_ROOTS.find((root) => root.startsWith('AgentProviderSession'))!;
  assert.ok(found(close, 'background', 'settleCodexSessionClose', /^restored\.settled\.then\(/u), "the close's receipt settlement");
});

test('the timing census recognizes literal aliases for both listener and event', () => {
  const source = ts.createSourceFile('listener.ts', `
    declare const target: { addEventListener(name: string, fn: () => void): void };
    const listen = 'addEventListener';
    const eventName = 'abort';
    target[listen](eventName, () => {});
    target[listen]('change', () => {});
    const bound = target.addEventListener.bind(target);
    bound(eventName, () => {});
    bound('change', () => {});
    const onAbort = target[listen].bind(target, eventName);
    const onChange = target.addEventListener.bind(target, 'change');
    onAbort(() => {});
    onChange(() => {});
  `, ts.ScriptTarget.Latest, true);
  const options = { strict: true, types: [] };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile;
  host.getSourceFile = (name, ...args) => name === source.fileName ? source : readSource(name, ...args);
  const checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
  const calls = source.statements.flatMap((stmt) => ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)
    ? [registersAbortListener(stmt.expression, checker)] : []);
  assert.deepEqual(calls, [true, false, true, false, true, false]);
});
