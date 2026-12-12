// ------------------------------------------------------------------------------------------------
//                displayPolicy.test.ts - Codex text is published raw by default and redacted only by a policy - Dependencies: mapper, displayText
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';

import type { CodexDisplay } from '../src/node/displayText.js';
import {
  mapCodexAppServerMessage,
  type CodexRuntimeMappingContext,
} from '../src/node/mapper.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { REDACTING_DISPLAY, WITH_REDACTING_POLICY, WITHOUT_DISPLAY_POLICY } from './support/codexMapping.js';

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId('codex-security-session'),
  turnId: parseAgentTurnId('codex-security-turn'),
  providerThreadId: 'thread-1',
  occurredAt: '2026-07-14T12:00:00.000Z',
  workingDirectory: '/workspace',
};

test('Codex item summaries and output deltas redact CLI-form credentials', async (t) => {
  const observe = (display?: CodexDisplay) => {
    const context = { ...CONTEXT, display };
    const item = mapCodexAppServerMessage({
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'command-with-secret', type: 'commandExecution', command: 'vendor-cli --api-key supersecretvalue' },
      },
    }, context);
    const output = mapCodexAppServerMessage({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'command-with-secret', delta: 'tool --token abcdefghijklmnop' },
    }, context);
    const itemEvent = item.events[0]?.event;
    const outputEvent = output.events[0]?.event;
    return {
      commandSummary: itemEvent?.type === 'item.started' && itemEvent.payload.itemKind === 'command_execution'
        ? itemEvent.payload.details?.commandSummary
        : null,
      delta: outputEvent?.type === 'content.delta' ? outputEvent.payload.delta : null,
      serialized: JSON.stringify({ item, output }),
    };
  };

  await t.test(WITHOUT_DISPLAY_POLICY, () => {
    const { commandSummary, delta } = observe();
    assert.equal(commandSummary, 'vendor-cli --api-key supersecretvalue');
    assert.equal(delta, 'tool --token abcdefghijklmnop');
  });
  await t.test(WITH_REDACTING_POLICY, () => {
    const { commandSummary, delta, serialized } = observe(REDACTING_DISPLAY);
    assert.ok(commandSummary);
    assert.ok(delta);
    assert.doesNotMatch(serialized, /supersecretvalue|abcdefghijklmnop/u);
  });
});

test('Codex failure observations redact credentials and host paths while discarding native detail bags', async (t) => {
  const NATIVE_DETAIL = /native-(?:account|misalignment|raw)/u;
  const credential = 'vendor-cli --api-key supersecretvalue';
  const locations = [
    'Request failed at /home/private-user/.codex/session.json',
    'Request failed at https://private-provider.example/responses',
    'Request failed at C:\\Users\\private-user\\session.json',
  ];
  const observe = (message: string, display?: CodexDisplay) => {
    const error = {
      message,
      code: 'native-raw-code-secret',
      status: 'native-raw-status-secret',
      codexErrorInfo: 'unauthorized',
      additionalDetails: 'native-account-details'.repeat(10_000),
      misalignment: { raw: 'native-misalignment-details' },
    };
    const messages: readonly CodexAppServerInboundMessage[] = [
      { method: 'error', params: { threadId: 'thread-1', turnId: 'turn-1', willRetry: true, error } },
      { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed', error } } },
    ];
    return messages.map((native) => {
      const mapped = mapCodexAppServerMessage(native, { ...CONTEXT, display });
      const event = mapped.events[0]?.event;
      const normalized = event?.type === 'runtime.retrying' ? event.payload.error
        : event?.type === 'turn.completed' && event.payload.outcome === 'failed' ? event.payload.error : null;
      return { message: normalized?.message, serialized: JSON.stringify(mapped) };
    });
  };

  await t.test(WITHOUT_DISPLAY_POLICY, () => {
    for (const observed of observe(credential)) assert.equal(observed.message, credential);
    for (const message of [credential, ...locations]) {
      for (const observed of observe(message)) assert.doesNotMatch(observed.serialized, NATIVE_DETAIL);
    }
  });
  await t.test(`${WITHOUT_DISPLAY_POLICY}, host paths and URLs are published as written`, () => {
    for (const message of locations) {
      for (const observed of observe(message)) assert.equal(observed.message, message);
    }
  });
  await t.test(WITH_REDACTING_POLICY, () => {
    for (const message of [credential, ...locations]) {
      for (const observed of observe(message, REDACTING_DISPLAY)) {
        assert.ok(observed.message);
        assert.doesNotMatch(observed.serialized, /supersecretvalue/u);
        assert.doesNotMatch(observed.serialized, NATIVE_DETAIL);
      }
    }
  });
});

test('Codex failure messages remain Unicode bounded and unknown classifications do not echo native prose', () => {
  for (const [codexErrorInfo, expectedMessage] of [
    ['rateLimitExceeded', 'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - 1)],
    ['unrecognizedFutureFailure', 'Codex app-server reported an error.'],
  ] as const) {
    const mapped = mapCodexAppServerMessage({
      method: 'error',
      params: {
        threadId: 'thread-1', turnId: 'turn-1', willRetry: false,
        error: { message: `${'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - 1)}🙂${'z'.repeat(2_000)}`, codexErrorInfo },
      },
    }, CONTEXT);
    const event = mapped.events[0]?.event;
    assert.equal(event?.type === 'runtime.error' ? event.payload.error.message : null, expectedMessage);
  }
});
