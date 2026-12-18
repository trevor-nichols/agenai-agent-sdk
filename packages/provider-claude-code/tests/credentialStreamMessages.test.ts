// ------------------------------------------------------------------------------------------------
//                credentialStreamMessages.test.ts - A key split across messages against the D56 oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// A reply cut at max_tokens and its continuation, in the same turn or the next, and a continuation cut again before the key
// ends (rule 4): neither side shows half the key (tests/credentialStreams.test.ts).

import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedStream } from './support/credentialOracle.js';
import { continued, items, OPTIONS, retried, settled, splitCovered, turnEvents, twiceContinued, VALUES } from './support/credentialStreamBlocks.js';
import { openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { CREDENTIAL, ORDINARY, PLACEHOLDER } from './support/routes.js';

const RESET = 2_000_000_000;
const USAGE_RETRY = { category: 'rate_limited', code: 'claude_code_usage_limit_retry', recovery: { kind: 'retry' } };
const TRANSPORT_RETRY = { category: 'transport', code: 'claude_code_api_retry', recovery: { kind: 'retry' } };
const COUNTERS = { attempt: 1, maxAttempts: 10, delayMs: 500 };
const PARTIAL = `Key: ${CREDENTIAL.slice(0, -4)}`;
const REPLY = `Key: ${CREDENTIAL}`;

async function retryTurn(t: Parameters<typeof turnEvents>[0], fields: Record<string, unknown>, fails = false) {
  const fixture = retried(PARTIAL, REPLY, { fails });
  const frames = fixture.events.map((event) => {
    const message = event.message;
    if (event.kind !== 'message' || !message || typeof message !== 'object' || !('subtype' in message) || message.subtype !== 'api_retry') return event;
    return { ...event, message: { ...message, ...fields } };
  });
  const events = await turnEvents(t, { ...fixture, events: frames });
  const retries = events.filter((event) => event.type === 'runtime.retrying');
  assert.equal(retries.length, 1, JSON.stringify(fields));
  assert.deepEqual(events.filter((event) => event.type === 'turn.completed').map((event) => event.payload.outcome), [fails ? 'failed' : 'completed']);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  const retry = retries[0]!;
  const { error: { message, ...error }, ...metadata } = retry.payload;
  assert.doesNotMatch(message, /native retry details|2000000000|future_limit/);
  return { events, retryIndex: events.indexOf(retry), payload: { ...metadata, error } };
}

for (const fails of [false, true]) {
  test(`a usage retry keeps both keys masked when the retried request ${fails ? 'fails' : 'succeeds'}`, async (t) => {
    const { events, retryIndex, payload } = await retryTurn(t, {
      error_status: 429, error: 'rate_limit', usage_limit: { resets_at: RESET, rate_limit_type: 'five_hour' },
      retry_delay_ms: fails ? 0 : 500, message: 'native retry details',
    }, fails);
    const attempts = settled(events);
    assert.deepEqual(attempts.map((item) => item.text), [PARTIAL, REPLY].map((text) => expectedStream(VALUES, text, [{ start: 0, text }])));
    assert.ok(attempts.every((item) => item.at !== undefined && item.at > retryIndex));
    assert.notEqual(attempts[0]?.status, 'completed');
    assert.equal(attempts[1]?.status, fails ? 'failed' : 'completed');
    if (fails) assert.equal(attempts[0]?.status, 'failed');
    assert.deepEqual(payload, { owner: 'provider', error: USAGE_RETRY, ...COUNTERS, delayMs: fails ? 0 : 500 });
  });
}

test('a reset with an unnamed or known limit preserves the native retry delay', async (t) => {
  for (const type of [undefined, 'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage']) {
    const usage_limit = type ? { resets_at: RESET, rate_limit_type: type } : { resets_at: RESET };
    const { payload } = await retryTurn(t, { usage_limit });
    assert.deepEqual(payload, { owner: 'provider', error: USAGE_RETRY, ...COUNTERS }, type);
  }
});

test('legacy retries and malformed or unknown usage limits stay on the transport path', async (t) => {
  const invalid = [null, [], {}, { rate_limit_type: 'five_hour' },
    ...[0, -1, 1.5, String(RESET), Number.MAX_SAFE_INTEGER + 1].map((resets_at) => ({ resets_at })),
    ...[null, 1, '', 'future_limit'].map((rate_limit_type) => ({ resets_at: RESET, rate_limit_type }))];
  for (const fields of [{}, ...invalid.map((usage_limit) => ({ error_status: 429, error: 'rate_limit', usage_limit }))]) {
    const { payload } = await retryTurn(t, fields);
    assert.deepEqual(payload, { owner: 'provider', error: TRANSPORT_RETRY, ...COUNTERS }, JSON.stringify(fields));
  }
});

test('retry counters survive independently and a contradictory maximum never invalidates the attempt', async (t) => {
  for (const [fields, expected] of [
    [{ attempt: 3, max_retries: 2 }, { attempt: 3, delayMs: 500 }],
    [{ attempt: 0, retry_delay_ms: -1 }, { maxAttempts: 10 }],
    [{ attempt: 1.5, max_retries: 0, retry_delay_ms: 0 }, { delayMs: 0 }],
    [{ max_retries: Number.MAX_SAFE_INTEGER + 1, retry_delay_ms: '500' }, { attempt: 1 }],
    [{ attempt: 2, max_retries: 2 }, { attempt: 2, maxAttempts: 2, delayMs: 500 }],
  ] as const) {
    const { payload } = await retryTurn(t, { usage_limit: { resets_at: RESET }, ...fields });
    assert.deepEqual(payload, { owner: 'provider', error: USAGE_RETRY, ...expected }, JSON.stringify(fields));
  }
});

test('a key split across messages: a max_tokens cut and its continuation, in the same turn or the next, never shows half the key', { timeout: 600_000 }, async (t) => {
  for (const nextTurn of [false, true]) {
    for (let at = 1; at < CREDENTIAL.length; at += 1) {
      for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
        const [cut, continuation] = [`Your ANTHROPIC_API_KEY is ${value.slice(0, at)}`, `${value.slice(at)} (from the environment).`];
        const { instance, directory } = await openTestInstance(t, [continued(cut, continuation, nextTurn)], OPTIONS);
        const { session } = await openTestSession(instance, directory);
        const events = [...(await runTestTurn(session as never, 'Go.', () => undefined, 'turn-1')).events,
          ...nextTurn ? (await runTestTurn(session as never, 'Continue.', () => undefined, 'turn-2')).events : []];
        await session.close({ reason: 'shutdown' });
        const found = items(events).slice(0, 2).map((entry) => entry.text);
        const label = `${protectedRun ? 'key' : 'twin'} ${nextTurn ? 'next turn' : 'same turn'} split at ${at}`;
        assert.deepEqual(found, protectedRun ? [cut, continuation].map((text) => expectedStream(VALUES, text, [{ start: 0, text }])) : [cut, continuation], label);
        if (protectedRun) splitCovered([found[0]?.replace('Your ANTHROPIC_API_KEY is ', 'Key: '), found[1]], at);
      }
    }
  }
});

test('a continuation that starts inside the key and is cut again before its end is replaced when it holds half the key or more (rule 4)', { timeout: 300_000 }, async (t) => {
  const half = Math.ceil(CREDENTIAL.length / 2);
  for (const length of [half - 1, half, CREDENTIAL.length - 2]) {
    for (const at of new Set([1, 2, CREDENTIAL.length - length - 1])) {
      for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
        const texts = [`Your ANTHROPIC_API_KEY is ${value.slice(0, at)}`, value.slice(at, at + length), `${value.slice(at + length)} (from the environment).`];
        const found = items(await turnEvents(t, twiceContinued(texts[0]!, texts[1]!, texts[2]!))).slice(0, 3).map((entry) => entry.text);
        const label = `${protectedRun ? 'key' : 'twin'} cut at ${at} and ${at + length}`;
        assert.deepEqual(found, protectedRun ? texts.map((text) => expectedStream(VALUES, text, [{ start: 0, text }])) : texts, label);
        if (protectedRun) assert.equal(found[1] === PLACEHOLDER, length * 2 >= CREDENTIAL.length, `${label}: the middle is replaced exactly when it holds half the key`);
      }
    }
  }
});
