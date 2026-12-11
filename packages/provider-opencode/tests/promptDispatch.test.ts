// ------------------------------------------------------------------------------------------------
//                promptDispatch.test.ts - Opening waits for its own reads, bounded; the turn after it never waits (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeIngressLimits } from '../src/node/ingressQueue.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until } from './support/harness.js';

const REQUEST_TIMEOUT_MS = 1_000;
/** A session OpenCode does not know: the router asks about it when it reads it, so its lookup proves ingress was read. */
const READ_MARKER = 'ses_dispatch_read_marker';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_dispatch0001', ordinal: 0 };
const held = (count: number) => Array.from({ length: count }, () => ({ delayMs: 600_000 }));

/** A turn of `deltas` text deltas, then a session the router looks up. */
function turn(deltas: number) {
  return openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    ...Array.from({ length: deltas }, (_, index) => ({ event: { type: 'session.text.delta', data: { ...message, delta: `word ${index} ` } } })),
    { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
    { event: { type: 'session.text.ended', data: { ...message, text: Array.from({ length: deltas }, (_, index) => `word ${index} `).join('') } } },
  ], 'msg_dispatch0001');
}

/**
 * How long opening took from its first read (`/api/info`, where its budget starts; starting OpenCode comes before it);
 * then, from when OpenCode received the prompt, when the turn's first output and the router's lookup came; the warnings
 * reported.
 */
async function opened(configReads: readonly unknown[], deltas: number, ingressLimits?: OpenCodeIngressLimits) {
  const diagnostics: OpenCodeDiagnostic[] = [];
  let info: number | undefined;
  const fetch: typeof globalThis.fetch = (url, init) => {
    if (new URL(String(url)).pathname === '/api/info') info ??= performance.now();
    return globalThis.fetch(url, init);
  };
  const harness = await createOpenCodeHarness({ events: [turn(deltas)], configReads } as never, {
    options: { fetch, limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS, serverStartTimeoutMs: 10_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    driverConfiguration: { credentials: 'harness-login' }, ...(ingressLimits ? { ingressLimits } : {}),
  });
  try {
    const session = await harness.createSession();
    const opening = performance.now() - info!;
    const outputs: AgentProviderOutput[] = [];
    let first: number | undefined;
    const reading = (async () => {
      for await (const output of session.startTurn(openCodeTurn('Go')).outputs) {
        first ??= performance.now();
        outputs.push(output);
      }
    })();
    const prompted = harness.requests().find((entry) => typeof entry.path === 'string' && entry.path.endsWith('/prompt'));
    await until(() => prompted !== undefined || harness.requests().some((entry) => typeof entry.path === 'string' && entry.path.endsWith('/prompt')),
      'the prompt reaches OpenCode');
    const prompt = performance.now();
    await until(() => first !== undefined && harness.requests().some((entry) => entry.path === `/api/session/${READ_MARKER}`), 'the turn\'s first output and the lookup');
    const after = performance.now() - prompt;
    await reading;
    return { opening, after, text: outputs.some((output) => output.kind === 'event' && output.event.type === 'content.delta'),
      late: diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late').length };
  } finally {
    await harness.dispose();
  }
}

test('opening waits for its configuration read, at most OpenCode\'s request timeout, then proceeds with a content-free warning; '
  + 'the turn after it neither waits nor holds its output', { timeout: 30_000 }, async () => {
  const { opening, after, text, late } = await opened(held(1), 2);
  assert.ok(opening >= 0.8 * REQUEST_TIMEOUT_MS && opening < 2 * REQUEST_TIMEOUT_MS, `opening took ${Math.round(opening)} ms`);
  assert.ok(late > 0, 'a content-free warning says opening proceeded without the read');
  assert.ok(after < REQUEST_TIMEOUT_MS / 2, `the first output came ${Math.round(after)} ms after the prompt`);
  assert.ok(text);
});

test('with every read held, eight ingress slots and four held items, the turn after opening publishes at once and its reader '
  + 'drains ingress: the first output and an ancestry lookup come within half a second of the prompt', { timeout: 30_000 }, async () => {
  const { opening, after, text } = await opened(held(8), 16, { maximumItems: 8, maximumHeldItems: 4 });
  assert.ok(opening < 2 * REQUEST_TIMEOUT_MS, `opening took ${Math.round(opening)} ms`);
  assert.ok(after < REQUEST_TIMEOUT_MS / 2, `the first output and the lookup came ${Math.round(after)} ms after the prompt`);
  assert.ok(text);
});
