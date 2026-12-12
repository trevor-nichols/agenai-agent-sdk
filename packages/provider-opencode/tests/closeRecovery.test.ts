// ------------------------------------------------------------------------------------------------
//                closeRecovery.test.ts - Close bounded once at its boundary, reaching OpenCode again until its deadline (review 27 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSelectedConfiguration, openCodeTurn, until } from './support/harness.js';
import { LIMITS, RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const DEADLINE = 800;
const limits = { serverStartTimeoutMs: DEADLINE / 2, requestTimeoutMs: 4_000 };
type Harness = Awaited<ReturnType<typeof createOpenCodeHarness>> | Awaited<ReturnType<typeof createOpenCodeAttachHarness>>;
const launches = (harness: Harness) => harness.requests().filter((row) => row.kind === 'launch').map((row) => row.pid as number);
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });

for (const kind of ['attached', 'spawned'] as const) {
  test(`close returns within its deadline on a ${kind} server while OpenCode is slow to list its pending permissions`, { timeout: 12_000 }, async () => {
    let [closing, held] = [false, false];
    const options = { limits, async fetch(url: string | URL | Request, init?: RequestInit) {
      const answer = await nativeFetch(url, init);
      if (closing && !held && new URL(String(url)).pathname === `${SESSION_PATH}/permission` && init?.method === 'GET') {
        held = true;
        await delay(2_250, undefined, { signal: init.signal! });
      }
      return answer;
    } };
    const harness = kind === 'attached' ? await createOpenCodeAttachHarness(RECORDED as never, { options })
      : await createOpenCodeHarness(RECORDED as never, { native: true, options });
    try {
      const session = await harness.resumeSession();
      const started = performance.now();
      closing = true;
      await Promise.resolve(session.close({ reason: 'idle' })).catch(() => undefined);
      const elapsed = Math.round(performance.now() - started);
      assert.equal(held, true, 'close asked for the pending permissions');
      assert.ok(elapsed < DEADLINE + 400, `close took ${elapsed} ms with a ${DEADLINE} ms deadline`);
    } finally {
      closing = false;
      await harness.dispose();
    }
  });

  test(`close reaches a ${kind} server again when it is lost during the ownership read, and puts the agent back through it`, { timeout: 12_000 }, async () => {
    let armed = false;
    let lost: Promise<void> | undefined;
    const diagnostics: string[] = [];
    const options = { limits: LIMITS, onDiagnostic: (item: { reasonCode: string }) => diagnostics.push(item.reasonCode),
      async fetch(url: string | URL | Request, init?: RequestInit) {
        if (armed && new URL(String(url)).pathname === SESSION_PATH && init?.method === 'GET') {
          armed = false;
          lost = (async () => {
            if ('restartServer' in harness) {
              await harness.server().stop();
              await until(() => diagnostics.includes('opencode_event_stream_failed'), 'the attachment failed');
              await harness.restartServer();
            } else {
              process.kill(launches(harness).at(-1)!, 'SIGKILL');
              await until(() => diagnostics.includes('opencode_process_exited'), 'the server exited');
            }
          })();
          await lost;
          throw new TypeError('OpenCode closed the connection');
        }
        return nativeFetch(url, init);
      } };
    const harness: Harness = kind === 'attached' ? await createOpenCodeAttachHarness(RECORDED as never, { options })
      : await createOpenCodeHarness(RECORDED as never, { options });
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      armed = true;
      await session.close({ reason: 'idle' });
      assert.ok(lost, 'close read the session to confirm it still owns the agent');
      await lost;
      const agent = 'restartServer' in harness
        ? ((await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json()) as { data: { agent?: string } }).data.agent
        : JSON.parse(readFileSync(join(harness.root, 'bin', 'opencode-peer', 'replay.json'), 'utf8')).sessions[SESSION_PATH.split('/').at(-1)!].agent;
      assert.deepEqual({ agent, notRestored: diagnostics.includes('opencode_settings_not_restored') }, { agent: 'build', notRestored: false });
    } finally {
      await harness.dispose();
    }
  });
}

test('close reaches an attached server again when it is lost at the read before a later setting\'s restore, and leaves both settings back', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  let restoredAgent = false;
  let lost: Promise<void> | undefined;
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      const endpoint = new URL(String(url));
      if (init?.method === 'POST' && endpoint.pathname === `${SESSION_PATH}/agent` && JSON.parse(String(init.body)).agent === 'build') {
        const answer = await nativeFetch(url, init);
        restoredAgent = true;
        return answer;
      }
      if (restoredAgent && !lost && init?.method === 'GET' && endpoint.pathname === SESSION_PATH) {
        lost = (async () => {
          await harness.server().stop();
          await until(() => diagnostics.includes('opencode_event_stream_failed'), 'the attachment failed');
          await harness.restartServer();
        })();
        await lost;
        throw new TypeError('OpenCode closed the connection');
      }
      return nativeFetch(url, init);
    } } });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Use a model'))).events.some((event) => event.type === 'turn.completed'));
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    await session.close({ reason: 'idle' });
    assert.ok(lost, 'close read the session again before the model\'s restore');
    const record = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent?: string; model?: { id?: string } } };
    assert.deepEqual({ agent: record.data.agent, terra: record.data.model?.id === 'gpt-6.1-terra', notRestored: diagnostics.includes('opencode_settings_not_restored') },
      { agent: 'build', terra: false, notRestored: false });
  } finally {
    await harness.dispose();
  }
});

test('close attaches again, until its deadline, to an attached server that comes back after a gap in close\'s catalog read', { timeout: 13_000 }, async () => {
  const diagnostics: string[] = [];
  let armed = false;
  let restarted: Promise<void> | undefined;
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      if (armed && new URL(String(url)).pathname === '/api/agent') {
        armed = false;
        await harness.server().stop();
        restarted = (async () => {
          await delay(450);
          await harness.restartServer();
        })();
        await until(() => diagnostics.includes('opencode_event_stream_failed'), 'the attachment failed');
        throw new TypeError('OpenCode shut down during the catalog read');
      }
      return nativeFetch(url, init);
    } } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    armed = true;
    const result = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: Error) => error.name);
    assert.ok(restarted, 'close read the catalogs');
    await restarted;
    const record = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent?: string } };
    assert.deepEqual({ result, agent: record.data.agent }, { result: 'closed', agent: 'build' });
  } finally {
    await restarted;
    await harness.dispose();
  }
});

test('past an attached close\'s deadline its work still confirms OpenCode settled: closing again sends nothing more', { timeout: 12_000 }, async () => {
  let [closing, held] = [false, false];
  const sent: string[] = [];
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits, async fetch(url, init) {
    const endpoint = new URL(String(url));
    if (closing) sent.push(`${init?.method ?? 'GET'} ${endpoint.pathname}`);
    const answer = await nativeFetch(url, init);
    // The catalog read close's reach makes, answered only after the deadline: the teardown then runs past it.
    if (closing && !held && endpoint.pathname === '/api/agent') {
      held = true;
      await delay(DEADLINE + 300);
    }
    return answer;
  } } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    closing = true;
    const first = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: Error) => error.name);
    assert.equal(first, 'OpenCodeTeardownError', 'the deadline came before the teardown');
    await until(() => sent.includes('GET /api/session/active'), 'the teardown read OpenCode\'s active sessions', 300);
    await delay(300);
    const before = sent.length;
    await session.close({ reason: 'idle' });
    assert.deepEqual(sent.slice(before), [], 'closing again found close\'s work done');
  } finally {
    await harness.dispose();
  }
});

test('a write already sent keeps its transport through shutdown: OpenCode\'s refusal arriving after close returned still settles it', { timeout: 12_000 }, async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const [deliver, delivered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ ...RECORDED, rejectedAgentWrites: [0], detachedTool: { shutdownMs: 2_400 } } as never,
    { native: true, options: { limits, onDiagnostic: (item) => diagnostics.push(item.reasonCode), async fetch(url, init) {
      const response = await nativeFetch(url, init);
      if (new URL(String(url)).pathname === `${SESSION_PATH}/agent` && init?.method === 'POST') {
        assert.equal(response.status, 400, 'OpenCode refused the write');
        entered.resolve(init.signal!);
        await deliver.promise;
        delivered.resolve();
      }
      return response;
    } } });
  let selecting: Promise<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    selecting = selection(session, 'agent', 'triage');
    const signal = await entered.promise;
    // The spawned server's stop goes on past the deadline, the tool shutting down: close's cleanup is owed (Codex's review 39 A).
    assert.equal(await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: { reasonCode?: string }) => error.reasonCode),
      'opencode_close_deadline_exceeded');
    const atReturn = { aborted: signal.aborted, serverAlive: alive(launches(harness).at(-1)!) };
    deliver.resolve();
    await delivered.promise;
    const result = await selecting;
    // Codex's review 39 A: unconfirmed at the deadline, never lost; the refusal settles the receipt and the restore completes.
    await until(() => diagnostics.includes('opencode_settings_restored_late'), 'the restore, completed once the refusal arrived');
    assert.deepEqual({ atReturn, selection: (result as { status: string }).status, unconfirmed: diagnostics.includes('opencode_setting_unconfirmed'),
      lost: diagnostics.includes('opencode_settings_not_restored') }, { atReturn: { aborted: false, serverAlive: true }, selection: 'failed', unconfirmed: true, lost: false });
  } finally {
    deliver.resolve();
    await selecting;
    await harness.dispose();
  }
});

test('a prompt receipt and its canonical read-back held past close\'s deadline leave no unhandled rejection', { timeout: 12_000 }, async () => {
  const entered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: { serverStartTimeoutMs: 400, requestTimeoutMs: 4_000 },
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      const path = new URL(String(url)).pathname;
      if (path === `${SESSION_PATH}/prompt` && init?.method === 'POST') {
        entered.resolve(response.status);
        await release.promise;
      }
      if (path === `${SESSION_PATH}/inbox` || path.startsWith(`${SESSION_PATH}/message/`)) await release.promise;
      return response;
    } } });
  let turn: Promise<unknown> | undefined;
  const before = unhandled.length;
  try {
    const session = await harness.resumeSession();
    turn = collectOpenCodeTurn(session, openCodeTurn('Start plan work', 'late-prompt', 'plan')).catch(() => undefined);
    assert.ok((await entered.promise) < 300);
    const result = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: Error) => error.name);
    await delay(150);
    assert.deepEqual({ result, unhandled: unhandled.length - before }, { result: 'OpenCodeTeardownError', unhandled: 0 });
  } finally {
    release.resolve();
    await turn;
    await harness.dispose();
  }
});
