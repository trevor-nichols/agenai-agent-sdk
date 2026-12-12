// ------------------------------------------------------------------------------------------------
//                fitterCoverage.test.ts - Every text field of every public result came through the fitter (D56, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import type { AgentAuthenticationProgress } from '@agen-ai/agent-runtime';

import { OPENCODE_IDENTIFIER_NAME, openCodeIdentifierSchema } from '../src/node/nativeIdentifiers.js';
import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { OPENCODE_RECORDINGS, openCodeRecordingPath, readOpenCodeRecording } from '../src/testing/index.js';
import { drive } from './support/drives.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { VOCABULARY_KEYS } from './support/planting.js';
import { publishedView, streamedItems } from './support/publishedView.js';
import { readOpenCodeOpenApi } from './support/schema.js';

/**
 * A protected value, and the run of it planted at the end of every native text: past half of it, so D56's view of a
 * whole native value replaces it, which the fitter alone applies; a whole-occurrence check would let it through.
 */
const VALUE = 'sk-fitter-0123456789';
const PARTIAL = VALUE.slice(0, 17);
const schema = openCodeIdentifierSchema(readOpenCodeOpenApi())!;
const structural = (key: string) => key === 'gate' || schema.members.has(key) || schema.vocabulary.has(key) || OPENCODE_IDENTIFIER_NAME.test(key);

/** Keys the provider branches on whose values OpenCode also writes as text of its own. */
const NATIVE_TEXT_KEYS: ReadonlySet<string> = new Set(['name', 'reason', 'reply']);

type Json = unknown;
type Counter = { planted: number; named: number };
const record = (value: Json): Record<string, Json> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, Json> : undefined;

/** Every native text with the partial run at its end; identifiers, tags and (in events) the names the provider branches on kept. */
function plant(value: Json, skip: ReadonlySet<string>, counter: Counter, key = ''): Json {
  if (typeof value === 'string') {
    if (!value || structural(key) || skip.has(key)) return value;
    counter.planted += 1;
    if (NATIVE_TEXT_KEYS.has(key)) counter.named += 1;
    return `${value} ${PARTIAL}`;
  }
  if (Array.isArray(value)) return value.map((entry) => plant(entry, skip, counter, key));
  const object = record(value);
  return object ? Object.fromEntries(Object.entries(object).map(([name, entry]) => [name, plant(entry, skip, counter, name)])) : value;
}

/** Each string leaf of a public result, by result kind: where the fitter replaced the run, and where it would have leaked. */
function fitted(kind: string, value: Json, into: Map<string, { replaced: number; leaked: string[] }>): void {
  const entry = into.get(kind) ?? { replaced: 0, leaked: [] };
  into.set(kind, entry);
  const walk = (current: Json) => {
    if (typeof current === 'string') {
      if (current.includes(PARTIAL)) entry.leaked.push(current.slice(0, 160));
      else if (current.includes('[REDACTED]')) entry.replaced += 1;
    } else if (Array.isArray(current)) current.forEach(walk);
    else for (const child of Object.values(record(current) ?? {})) walk(child);
  };
  walk(value);
}

/** Every recording with its native texts planted (except under `eventSkip` in its events), each public result walked. */
async function sweep(t: TestContext, eventSkip: ReadonlySet<string>): Promise<Counter> {
  const results = new Map<string, { replaced: number; leaked: string[] }>();
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as Record<string, Json>;
  const counter = { planted: 0, named: 0 };
  const inEvents = { planted: 0, named: 0 };
  const catalogSkip = new Set([...VOCABULARY_KEYS].filter((key) => key !== 'name'));
  const corp = { id: 'corp', name: 'Corp', methods: [{ id: 'browser', type: 'oauth', label: 'Browser login' }],
    connections: [{ type: 'credential', method: 'oauth', id: 'cred_corp_fitted', label: 'Work account' }] };
  const planted = plant({ ...catalogs, integrations: { ...(record(catalogs.integrations) ?? {}), data: [...(record(catalogs.integrations)?.data as Json[]), corp] } },
    catalogSkip, counter);
  for (const name of OPENCODE_RECORDINGS) {
    const diagnostics: OpenCodeDiagnostic[] = [];
    // A streamed part's deltas are pieces of one value whose end is the part's: the stream oracles and the case below cover them.
    const events = readOpenCodeRecording(name).map((entry) => (/^session\.(?:text|reasoning)\.(?:delta|ended)$/u.test(entry.event.type) ? entry
      : plant(entry, eventSkip, inEvents)));
    const harness = await createOpenCodeHarness({ events: [events as never], catalogs: planted as never,
      oauth: { 'openai:chatgpt-browser': { polls: 1, outcome: 'complete', url: `https://auth.example.com/oauth/authorize?state=${PARTIAL}` } } } as never,
    { options: { extraSecretValues: [VALUE], onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { loginPollIntervalMs: 20 } },
      driverConfiguration: { credentials: 'harness-login' } });
    try {
      const { record: driven, session } = await drive(name, (selections) => harness.createSession(openCodeSelectedConfiguration(selections)));
      const view = await publishedView(session, driven.outputs, { errors: [] });
      fitted('events', view.events, results);
      fitted('catalog', view.catalog, results);
      fitted('inspected collaboration nodes', view.inspected, results);
      fitted('environment', view.environment, results);
      fitted('turn results', driven.results, results);
      const authentication = harness.instance.adapter.authentication;
      if (authentication.kind === 'supported') {
        fitted('login methods', await authentication.listMethods!(), results);
        const progress: AgentAuthenticationProgress[] = [];
        for await (const output of authentication.start({ attemptId: `login:${name}`, flow: 'browser', methodId: 'openai:chatgpt-browser' })) {
          if (output.kind === 'authentication') progress.push(output.progress);
        }
        fitted('authentication flows', progress, results);
      }
      fitted('readiness', await harness.checkReadiness(), results);
      fitted('diagnostics', diagnostics, results);
    } finally {
      await harness.dispose();
    }
  }
  t.diagnostic(`planted ${counter.planted + inEvents.planted} native texts (${inEvents.named} under ${[...NATIVE_TEXT_KEYS].join(', ')} in events); `
    + `fitted fields per result: ${JSON.stringify(Object.fromEntries([...results].map(([kind, { replaced }]) => [kind, replaced])))}`);
  assert.deepEqual([...results].flatMap(([kind, { leaked }]) => leaked.map((text) => `${kind}: ${text}`)), []);
  for (const kind of ['events', 'catalog', 'login methods', 'authentication flows', 'readiness']) {
    assert.ok((results.get(kind)?.replaced ?? 0) > 0, `${kind}: no fitted field was published`);
  }
  return inEvents;
}

test('every text-bearing field of every public result is fitted: a run past half a protected value at a native value\'s end never survives',
  { timeout: 600_000 }, async (t) => {
    await sweep(t, VOCABULARY_KEYS);
  });

test('the `name`, `reason` and `reply` OpenCode writes are its text too: planted in every event as well, nothing of the run survives',
  { timeout: 600_000 }, async (t) => {
    const inEvents = await sweep(t, new Set([...VOCABULARY_KEYS].filter((key) => !NATIVE_TEXT_KEYS.has(key))));
    assert.ok(inEvents.named > 0, 'no event carried one of these keys');
  });

/** Half of `SECRET` and more, which a stream publishes as ordinary text once OpenCode's next delta diverges from it. */
const SECRET = 'test-value-0000-abcdefgh';
const PIECE = 'test-value-0000-ab';

/** Every login flow OpenCode offers, each writing `PIECE` raw: a browser URL, a device code in the URL or the instructions, a pasted-code login. */
const LOGINS = [
  ['browser', 'openai:chatgpt-browser', { url: `https://auth.example.com/oauth/authorize?state=${PIECE}` }],
  ['device_code', 'opencode:device', { url: `https://opencode.ai/device?user_code=${PIECE}` }],
  ['device_code', 'openai:chatgpt-headless', { url: 'https://auth.example.com/device', instructions: `Enter code: ${PIECE}` }],
  ['browser', 'openai:chatgpt-token-sharing', { mode: 'code', instructions: `Paste the code for ${PIECE}` }],
] as const;
/** OpenCode's integrations, each named `PIECE`: the label of every account a login saves. */
const INTEGRATIONS = (() => {
  const integrations = record(record(JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')))?.integrations)!;
  return { ...integrations, data: (integrations.data as Json[]).map((entry) => ({ ...record(entry), name: PIECE })) };
})();
const RESETS = Date.parse('2099-01-01T00:00:00.000Z');
const meter = { percent: 24, limited: false, resetsAt: RESETS };
/** OpenCode's Console limits for a workspace and a budget model OpenCode names `PIECE`. */
const LIMITS = { workspace: { id: 'wrk_1', name: PIECE, usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
  go: { rolling: meter, weekly: meter, monthly: meter },
  budgets: [{ id: 'bud_1', limit: 50, spent: 12.345, scope: 'combined', per: 'set', coverage: 'models', vendors: [], picked: true, shared: false,
    models: [{ providerID: 'anthropic', modelID: 'claude-opus-5', name: PIECE, spent: 12.345 }], resetsAt: RESETS }] };

/** A streamed text part, in its own assistant message, of these deltas. */
function textPart(messageId: string, deltas: readonly string[]) {
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: messageId, ordinal: 0 };
  return [{ event: { type: 'session.text.started', data: message } },
    ...deltas.map((delta) => ({ event: { type: 'session.text.delta', data: { ...message, delta } } })),
    { event: { type: 'session.text.ended', data: { ...message, text: deltas.join('') } } }];
}

/** What OpenCode writing `PIECE` raw publishes, after a part that streamed `PIECE` as ordinary text (or with none before it). */
async function afterPiece(published: boolean) {
  const turn = openCodeSyntheticTurn([...(published ? textPart('msg_equal0001', [`Note: ${PIECE}`, 't', 'ail.']) : []),
    ...textPart('msg_equal0002', ['Key: ', PIECE])], 'msg_equal0001');
  const harness = await createOpenCodeHarness({ events: [turn], integrations: INTEGRATIONS, usageLimits: LIMITS,
    oauth: Object.fromEntries(LOGINS.map(([, methodId, script]) => [methodId, { polls: 1, ...('mode' in script ? {} : { outcome: 'complete' }), ...script }])) } as never,
  { options: { extraSecretValues: [SECRET], limits: { loginPollIntervalMs: 20 } }, driverConfiguration: { credentials: 'harness-login' } });
  try {
    const streamed = streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Note'))).outputs);
    const quota = harness.instance.accountQuota;
    assert.ok(quota.kind === 'query_and_observe');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.ok(snapshot.state === 'available');
    const authentication = harness.instance.adapter.authentication;
    assert.ok(authentication.kind === 'supported');
    const logins: Record<string, Json>[][] = [];
    for (const [flow, methodId] of LOGINS) {
      const progress: AgentAuthenticationProgress[] = [];
      for await (const output of authentication.start({ attemptId: `login:${methodId}`, flow, methodId })) {
        if (output.kind === 'authentication') progress.push(output.progress);
      }
      logins.push(progress.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'occurredAt' && key !== 'expiresAt'))));
    }
    return { streamed, quota: [snapshot.accountLabel, ...snapshot.windows.map((window) => window.label)], logins };
  } finally {
    await harness.dispose();
  }
}

test('raw text equal to a piece a stream published earlier is still raw: a later stream, the Console quota, every login flow and the '
  + 'accounts they save, where OpenCode writes that piece, are fitted whole, as without the earlier part', { timeout: 120_000 }, async () => {
  const [after, alone] = [await afterPiece(true), await afterPiece(false)];
  assert.deepEqual(after.streamed, [`Note: ${PIECE}tail.`, 'Key: [REDACTED]'], 'the first part published the piece as ordinary text');
  assert.deepEqual(alone.streamed, ['Key: [REDACTED]']);
  assert.deepEqual(after.quota.filter((label) => label === '[REDACTED]' || label?.startsWith('Console budget')), ['[REDACTED]', 'Console budget: [REDACTED]']);
  const waiting = after.logins.map((progress) => progress.find(({ status }) => status === 'awaiting_user'));
  const url = 'https://opencode.ai/device?user_code=[REDACTED]';
  assert.deepEqual(waiting.map((entry) => entry && [entry.verificationUrl, entry.userCode, entry.interaction]), [
    ['https://auth.example.com/oauth/authorize?state=[REDACTED]', undefined, { kind: 'browser', url: 'https://auth.example.com/oauth/authorize?state=[REDACTED]' }],
    [url, '[REDACTED]', { kind: 'device_code', verificationUrl: url, userCode: '[REDACTED]' }],
    ['https://auth.example.com/device', '[REDACTED]', { kind: 'device_code', verificationUrl: 'https://auth.example.com/device', userCode: '[REDACTED]' }],
    undefined,
  ]);
  assert.deepEqual(after.logins.map((progress) => progress.at(-1)?.status), ['completed', 'completed', 'completed', 'failed']);
  assert.deepEqual(after.logins.slice(0, 3).map((progress) => progress.at(-1)?.accountLabel), ['[REDACTED]', '[REDACTED]', '[REDACTED]']);
  assert.equal(JSON.stringify([after.streamed.slice(1), after.quota, after.logins]).includes(PIECE.slice(0, 13)), false);
  assert.deepEqual({ quota: after.quota, logins: after.logins }, { quota: alone.quota, logins: alone.logins });
});
