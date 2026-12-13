// ------------------------------------------------------------------------------------------------
//                departedReceipts.test.ts - A waiter present at OpenCode's answer that leaves before its receipt is owed one report, on both routes (item 7, review 54 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { until } from './support/harness.js';
import { OPENCODE_SIGN_IN_LIMITS as LIMITS, openCodeAuthentication, openCodeSignIn } from './support/signInRoutes.js';

type Authentication = ReturnType<typeof openCodeAuthentication>;
type Gate = ReturnType<typeof heldAnswer>;

const LATE = 'opencode_write_settled_unawaited';
const METHOD_ID = 'openai:chatgpt-browser';
const ATTEMPT = 'login:test-value-0000';
const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
/** Two saved OpenAI accounts for the sign-out to remove; OpenCode's default model is OpenAI's. */
const SIGNED_IN = {
  integrations: { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) => ({ ...entry,
    connections: entry.id !== 'openai' ? [] : [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' },
      { type: 'credential', id: 'cred_openai_oauth', label: 'OpenAI 2', method: 'oauth' }] })) },
  providers: { data: [...catalogs.providers.data, { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] },
};

const status = (row: IteratorResult<AgentProviderOutput>) => (row.value?.kind === 'authentication' ? row.value.progress.status : undefined);
const outcome = (work: Promise<IteratorResult<AgentProviderOutput>>) => work.then(status, (error: Error) => error.name);
const promptly = <T>(work: Promise<T>) => Promise.race([work, delay(400, 'pending' as const, { ref: false })]);

/** Holds the first answer `matches` picks from the provider after OpenCode gave it; with `body`, only that answer's body. */
function heldAnswer(matches: (method: string, path: string, earlier: readonly string[]) => boolean, body = false) {
  const earlier: string[] = [];
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let armed = true;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    const answer = await globalThis.fetch(url, init);
    const picked = armed && matches(method, path, earlier);
    earlier.push(`${method} ${path}`);
    if (!picked) return answer;
    armed = false;
    if (!body) {
      entered.resolve();
      await released.promise;
      return answer;
    }
    const text = await answer.text();
    // Pulled only as the provider reads the body, once OpenCode's answer was heard; a timer turn lets the provider take
    // that answer as the write's settlement before the reader leaves.
    const stream = new ReadableStream({ async pull(controller) {
      await delay(20);
      entered.resolve();
      await released.promise;
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    } }, { highWaterMark: 0 });
    return new Response(stream, { status: answer.status, headers: answer.headers });
  };
  return { fetch, entered: entered.promise, release: () => released.resolve() };
}
const afterCancel = (method: string, path: string, earlier: readonly string[]) => method === 'GET' && path.includes('/connect/oauth/')
  && earlier.some((row) => row.startsWith('DELETE ') && row.includes('/connect/oauth/'));

/** Each public write whose receipt waits on the provider's own work after OpenCode answered it. */
const SHAPES: readonly Readonly<{
  label: string;
  scenario: OpenCodeScriptedScenario;
  gate: () => Gate;
  drive: (auth: Authentication, gate: Gate, leaves: boolean) => Promise<unknown[]>;
  results: (leaves: boolean) => unknown[];
  late: readonly string[];
}>[] = [{
  label: 'a sign-out caller, during its account read after the removals',
  scenario: { events: ['native-turn'], ...SIGNED_IN },
  gate: () => heldAnswer((method, path, earlier) => method === 'GET' && path === '/api/integration/openai'
    && earlier.some((row) => row.startsWith('DELETE /api/credential/'))),
  async drive(auth, gate, leaves) {
    assert.ok(auth.signOut);
    const controller = new AbortController();
    const result = Promise.resolve(auth.signOut({ signal: controller.signal })).then((value) => value.status);
    await gate.entered;
    if (leaves) controller.abort();
    const left = leaves ? await promptly(result) : undefined;
    gate.release();
    return [left ?? await result];
  },
  results: (leaves) => [leaves ? 'accepted' : 'completed'],
  late: ['credential.remove', 'credential.remove'],
}, {
  label: 'a login cancel caller with its reader, during the status read after OpenCode\'s answer',
  scenario: { events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 100, outcome: 'complete' } } },
  gate: () => heldAnswer(afterCancel),
  async drive(auth, gate, leaves) {
    const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
    const opened = status(await reader.next());
    const controller = new AbortController();
    const cancel = Promise.resolve(auth.cancel({ attemptId: ATTEMPT, signal: controller.signal })).then((value) => value.status);
    await gate.entered;
    // The cancel caller leaves either way; the reader leaves too, or stays for the attempt's outcome.
    controller.abort();
    const results = [opened, await promptly(cancel)];
    if (leaves) results.push(await promptly(reader.return!().then(() => 'returned')));
    gate.release();
    if (!leaves) results.push(await outcome(reader.next()), (await reader.next()).done);
    return results;
  },
  results: (leaves) => ['awaiting_user', 'accepted', ...(leaves ? ['returned'] : ['canceled', true])],
  late: ['integration.oauth.cancel'],
}, {
  label: 'an expiring sign-in reader, during the status read after the expiry DELETE',
  scenario: { events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 9999, outcome: 'complete' } } },
  gate: () => heldAnswer(afterCancel),
  async drive(auth, gate, leaves) {
    const controller = new AbortController();
    const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID, signal: controller.signal,
      deadlineAt: new Date(Date.now() + 1500).toISOString() })[Symbol.asyncIterator]();
    const opened = status(await reader.next());
    const terminal = outcome(reader.next());
    await gate.entered;
    if (leaves) controller.abort();
    const left = leaves ? await promptly(terminal) : undefined;
    gate.release();
    return [opened, left ?? await terminal];
  },
  results: (leaves) => ['awaiting_user', leaves ? 'AbortError' : 'expired'],
  late: ['integration.oauth.cancel'],
}, {
  label: 'a sign-in reader, while OpenCode\'s answer to the OAuth start is read',
  scenario: { events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 100, outcome: 'complete' } } },
  gate: () => heldAnswer((method, path) => method === 'POST' && path.endsWith('/connect/oauth'), true),
  async drive(auth, gate, leaves) {
    const controller = new AbortController();
    const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID, signal: controller.signal })[Symbol.asyncIterator]();
    const first = outcome(reader.next());
    await gate.entered;
    if (leaves) controller.abort();
    const left = leaves ? await promptly(first) : undefined;
    gate.release();
    if (leaves) return [left];
    const opened = await first;
    await auth.cancel({ attemptId: ATTEMPT });
    return [opened];
  },
  results: (leaves) => [leaves ? 'AbortError' : 'awaiting_user'],
  // The start's answer, and the attempt's outcome no reader received once the provider canceled it (the 09:46 ruling).
  late: ['integration.connect.oauth', 'integration.oauth.cancel'],
}];

for (const raw of [false, true]) {
  for (const mode of ['attached', 'spawned'] as const) {
    for (const shape of SHAPES) {
      for (const leaves of [true, false]) {
        test(`${raw ? 'raw' : 'registry'} ${mode}: ${shape.label}, ${leaves ? 'leaves before its receipt: one report each' : 'stays for its receipt: none'}`,
          { timeout: 20_000 }, async () => {
            const late: string[] = [];
            const gate = shape.gate();
            const harness = await openCodeSignIn(mode, raw, shape.scenario, { limits: LIMITS, fetch: gate.fetch,
              onDiagnostic(entry) { if (entry.reasonCode === LATE && entry.operation) late.push(entry.operation); } });
            const expected = leaves ? shape.late : [];
            try {
              assert.deepEqual(await shape.drive(openCodeAuthentication(harness.instance), gate, leaves), shape.results(leaves));
              if (expected.length > 0) await until(() => late.length >= expected.length, 'OpenCode\'s answer reported');
              await delay(300);
            } finally {
              gate.release();
              await harness.dispose();
            }
            assert.deepEqual(late, expected);
          });
      }
    }
  }
}
