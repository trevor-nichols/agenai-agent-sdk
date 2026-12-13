// ------------------------------------------------------------------------------------------------
//                ownerAdmission.test.ts - Work is admitted as it is asked, and close's one cutoff refuses everything after it (lifecycle census)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, openCodeSelectedConfiguration, openCodeTurn, until } from './support/harness.js';
import { direct, launches, LIMITS, RECORDED, SERVERS, SESSION_PATH, writes } from './support/lifecycleScene.js';
import { request, wireFates } from './support/wireFates.js';

const TERRA = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
type Selecting = { configuration: { applyConfigurationSelection(input: unknown): Promise<Readonly<{ status: string; error?: { code: string } }>> } };
const select = (session: AgentProviderSession, optionId: string, extra: Readonly<Record<string, unknown>> = {}) => (session as unknown as Selecting)
  .configuration.applyConfigurationSelection({ selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId } }, ...extra });

for (const [kind] of SERVERS) {
  test(`a turn asked from a selection's callback, on a ${kind} server, is refused busy: no prompt goes before the switch`, { timeout: 15_000 }, async () => {
    const harness = await direct(kind, RECORDED as never, { limits: LIMITS });
    try {
      const session = await harness.resumeSession();
      let refused: unknown;
      const result = await select(session, 'triage', { onProviderExecutionStarted() {
        try { session.startTurn(openCodeTurn('Sneaks in', 'sneak')); } catch (error) { refused = error; }
      } });
      assert.equal(result.status, 'completed');
      assert.equal((refused as { reasonCode?: string } | undefined)?.reasonCode, 'opencode_session_busy');
      assert.deepEqual(writes(harness, /\/(agent|prompt)$/u).map((entry) => entry.body.agent ?? 'prompt'), ['triage']);
    } finally {
      await harness.dispose();
    }
  });

  test(`a selection of what OpenCode holds, its read overtaken by close, on a ${kind} server, fails closed and changes nothing`, { timeout: 15_000 }, async () => {
    const fates = wireFates();
    const harness = await direct(kind, RECORDED as never, { limits: LIMITS, fetch: fates.fetch });
    try {
      const session = await harness.resumeSession();
      fates.on(({ method, path }) => method === 'GET' && path === SESSION_PATH, { kind: 'held' });
      const result = select(session, 'build');
      await fates.arrived;
      const closing = session.close({ reason: 'idle' });
      fates.release();
      await closing;
      assert.deepEqual(await result.then(({ status, error }) => ({ status, code: error?.code })), { status: 'failed', code: 'opencode_provider_session_closed' });
    } finally {
      fates.release();
      await harness.dispose();
    }
  });

  test(`close asked again as the turn close stopped ends, while close's work runs, on a ${kind} server, runs one close body`, { timeout: 15_000 }, async () => {
    let inner: unknown;
    let session: AgentProviderSession | undefined;
    const fates = wireFates();
    const harness = await direct(kind, RECORDED as never, { limits: LIMITS, fetch: fates.fetch });
    try {
      session = await harness.resumeSession(TERRA);
      fates.on(request('POST', '/prompt'), { kind: 'held' });
      // Close stops the turn OpenCode has not accepted; the turn's end asks close again while close's work goes on.
      const turn = collectOpenCodeTurn(session, openCodeTurn('Aborted as it starts')).catch((error: Error) => error)
        .finally(() => { inner ??= session!.close({ reason: 'idle' }); });
      await fates.arrived;
      const outer = session.close({ reason: 'idle' });
      fates.release();
      await Promise.all([outer, turn]);
      await inner;
      assert.ok(inner, 'the turn\'s end asked close again');
      // One close body: the turn's switch put back once, and nothing sent after the restore.
      const sent = harness.requests().filter((entry) => entry.kind === 'request' && entry.method !== 'GET')
        .map((entry) => `${entry.method} ${String(entry.path).split('/').at(-1)} ${(entry.body as { model?: { id?: string } } | undefined)?.model?.id ?? ''}`);
      assert.deepEqual(sent, ['POST model gpt-6.1-terra', 'POST prompt ', 'DELETE msg_review25_turn ', 'POST model gpt-6.1-sol']);
    } finally {
      fates.release();
      await harness.dispose();
    }
  });
}

test('the session environment asked once close began acquires nothing: no replacement starts for a closing session', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  const harness = await direct('spawned', { ...RECORDED, exitWhenIdleMs: 65 } as never, { limits: LIMITS,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode) });
  try {
    const session = await harness.resumeSession();
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Initial'))).events.length > 0);
    await until(() => diagnostics.includes('opencode_process_exited'), 'the first server exited');
    const closing = session.close({ reason: 'idle' });
    const read = (session.environment as unknown as { readEnvironment(input: unknown): Promise<unknown> })
      .readEnvironment({ environmentId: 'session', signal: new AbortController().signal }).then(() => 'read', (error: { reasonCode?: string }) => error.reasonCode);
    await closing;
    assert.deepEqual({ read: await read, launches: launches(harness) }, { read: 'opencode_provider_session_closed', launches: 1 });
  } finally {
    await harness.dispose();
  }
});

test('a turn admitted before close, read only once close began, acquires nothing: no replacement starts for it', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  const harness = await direct('spawned', { ...RECORDED, exitWhenIdleMs: 65 } as never, { limits: LIMITS,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode) });
  try {
    const session = await harness.resumeSession();
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Initial'))).events.length > 0);
    await until(() => diagnostics.includes('opencode_process_exited'), 'the first server exited');
    const execution = session.startTurn(openCodeTurn('Admitted before close'));
    const closing = session.close({ reason: 'idle' });
    const read = (async () => { for await (const output of execution.outputs) void output; })().then(() => 'read', () => 'refused');
    await closing;
    await read;
    assert.equal(launches(harness), 1);
  } finally {
    await harness.dispose();
  }
});
