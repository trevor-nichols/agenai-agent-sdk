// ------------------------------------------------------------------------------------------------
//                mapperConfigurationWarning.test.ts - Codex's configuration warnings are shown as Codex wrote them - Dependencies: displayTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { publishDisplayTurn } from './support/displayTurn.js';

const THREAD = 'thread-display';
const TURN = 'turn-display';
const warning = (params: CodexJsonObject) => ({ method: 'configWarning', params }) as CodexAppServerInboundMessage;
const LONG = 'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - 10);

/** Each shape Codex 0.167.2 and a newer Codex may give a configuration warning. */
const WARNINGS_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    warning({ summary: '  Unknown key `profiles.fast.mdoel`  ', details: '  in /workspace/.codex/config.toml  ', path: '/workspace/.codex/config.toml', range: null }),
    warning({ details: 'A newer Codex moved its summary.' }),
    warning({}),
    warning({ summary: 'y'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH), details: 'No room is left for these details.' }),
    warning({ summary: LONG, details: 'abcdefghijklmnop' }),
  ],
  afterApproval: [{ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } }],
};

test("a configuration warning shows Codex's summary and details, within the message's bound, or says only that Codex warned", async () => {
  const publication = publishDisplayTurn(WARNINGS_TURN, undefined);
  await assert.doesNotReject(publication, 'each warning is a valid protocol message, so the turn completes');
  const messages = (await publication).events.flatMap((event) =>
    event.type === 'runtime.warning' && event.payload.code === 'codex_configuration_warning' ? [event.payload.message] : []);
  assert.deepEqual(messages, [
    'Unknown key `profiles.fast.mdoel`',
    'in /workspace/.codex/config.toml',
    'A newer Codex moved its summary.',
    'Codex reported a configuration warning.',
    'y'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH),
    'No room is left for these details.',
    LONG,
    'abcdefghijklmnop',
  ]);
});
