// ------------------------------------------------------------------------------------------------
//                unreadSettings.test.ts - What OpenCode did not tell in time never silently changes or blocks a turn (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentTurnInputPart } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, type OpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, ofType,
  runOpenCodeTurn, select, until } from './support/harness.js';

const held = [{ delayMs: 600_000 }];
const limits = { options: { limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? entry.body?.model ?? null]);

test('a variant chosen for OpenCode\'s default model, which OpenCode did not tell in time, is not applied silently: the turn says '
  + 'so in a content-free warning, and OpenCode runs with its own', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogReads: { '/api/model/default': held } } as never, limits);
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'variant', optionId: 'low' }]));
    const events = await runOpenCodeTurn(session, openCodeTurn('Go'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(ofType(events, 'runtime.warning').map(({ payload }) => payload.code), ['opencode_setting_unapplied']);
    assert.deepEqual(writes(harness), [['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

for (const [label, configuration] of [
  ['OpenCode\'s default model', []],
  ['an image model the member chose', [{ key: 'model', optionId: 'openai/gpt-6.2-sol' }]],
] as const) {
  test(`images for ${label}, whose capabilities OpenCode did not tell in time, are sent: OpenCode decides`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: ['image-and-skill'],
      catalogReads: { '/api/model': held, '/api/model/default': held } } as never, limits);
    try {
      const file = join(harness.root, 'image.png');
      writeFileSync(file, PNG);
      const part: AgentTurnInputPart = { type: 'image', source: { type: 'local_file', path: file, mediaType: 'image/png', byteSize: PNG.byteLength,
        widthPixels: 1, heightPixels: 1, sha256: createHash('sha256').update(PNG).digest('hex') } };
      const session = await harness.createSession(openCodeSelectedConfiguration(configuration));
      const events = await runOpenCodeTurn(session, { ...openCodeTurn('Describe'), parts: [{ type: 'text', text: 'What color?' }, part] });
      assert.equal(events.at(-1)?.type, 'turn.completed');
      assert.ok(harness.requests().some((entry) => entry.path === `/api/session/${OPENCODE_TEST_SESSION}/prompt`));
    } finally {
      await harness.dispose();
    }
  });
}

/** A session with `build` chosen, whose read after its first turn OpenCode holds: the next turn starts with its agents unread. */
async function afterUnreadAgents(scenario: Readonly<Record<string, unknown>> = {}) {
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn([], 'msg_unread_a'), ...openCodeSyntheticTurn([], 'msg_unread_b')]],
    catalogReads: { '/api/agent': [{}, ...held, ...held] }, ...scenario } as never,
  { options: { ...limits.options, onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) } });
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'build' }]));
  assert.equal((await runOpenCodeTurn(session, openCodeTurn('Look around', '1'))).at(-1)?.type, 'turn.completed');
  await until(() => diagnostics.includes('opencode_catalog_read_late'), 'the agent list read after the turn ends late');
  return { harness, session };
}

test('a plan turn while OpenCode did not tell its agents in time, with `build` known to put back, is left to OpenCode: plan mode '
  + 'is written, and `build` comes back', { timeout: 30_000 }, async () => {
  const { harness, session } = await afterUnreadAgents();
  try {
    assert.equal((await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'))).at(-1)?.type, 'turn.completed');
    assert.deepEqual(writes(harness), [['agent', 'build'], ['prompt', null], ['agent', 'plan'], ['prompt', null], ['agent', 'build']]);
  } finally {
    await harness.dispose();
  }
});

test('a plan turn OpenCode refuses the plan agent for, its agents unread, fails with OpenCode\'s refusal and sends no prompt', { timeout: 30_000 }, async () => {
  const { harness, session } = await afterUnreadAgents({ rejectedAgents: ['plan'] });
  try {
    const events = await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'));
    const ended = events.at(-1) as { type: string; payload?: { outcome?: string; error?: { code?: string } } };
    assert.deepEqual([ended.type, ended.payload?.outcome, ended.payload?.error?.code], ['turn.completed', 'failed', 'opencode_transport_invalid_request']);
    assert.deepEqual(writes(harness), [['agent', 'build'], ['prompt', null], ['agent', 'plan']]);
  } finally {
    await harness.dispose();
  }
});
