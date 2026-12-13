// ------------------------------------------------------------------------------------------------
//                carriedContinuation.test.ts - A call carried into the next turn starts again from OpenCode's text (D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, select } from './support/harness.js';

const CHILD = 'ses_carried_continued1';
const LATE = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
const call = { id: 'call_carried_continued', assistantMessageID: 'msg_carried_continued' };
const child = (type: string, data: Readonly<Record<string, unknown>> = {}, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: CHILD, ...data } } });

const CASES = [
  { name: 'an 8-character credential ends the command', secret: 'L7tv0xQ9', tail: 'L7tv0xQ9', permission: false },
  { name: 'an 8-character credential ends the command and OpenCode asks to run it', secret: 'L7tv0xQ9', tail: 'L7tv0xQ9', permission: true },
  { name: 'the command ends in 6 of an 8-character credential', secret: 'Q2wz8mKp', tail: 'Q2wz8m', permission: false },
] as const;

for (const row of CASES) {
  test(`${row.name}, learned after the call was published: the call's next turn starts and ends within its bounds, without the credential`, { timeout: 90_000 }, async () => {
    const command = `${'c'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - row.tail.length)}${row.tail}`;
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-carried-continued-')));
    const ask = row.permission ? [
      child('permission.asked', { id: 'per_carried_continued', action: 'bash', resources: ['printf built'], save: [],
        source: { type: 'tool', messageID: call.assistantMessageID, id: call.id } }),
      child('permission.replied', { requestID: 'per_carried_continued', reply: 'once' }, 'permission:per_carried_continued'),
    ] : [];
    const harness = await createOpenCodeHarness({ events: [[
      ...openCodeSyntheticTurn([
        child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Background build' }), child('session.execution.started'),
        child('session.tool.input.started', { ...call, name: 'bash' }), child('session.tool.called', { ...call, input: { command }, executed: true }),
        { pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
      ], 'msg_first_carried_continued'),
      ...openCodeSyntheticTurn([
        ...ask,
        child('session.tool.success', { ...call, content: [{ type: 'text', text: 'built' }], metadata: { exit: 0 }, executed: true }),
        child('session.execution.succeeded'),
      ], 'msg_next_carried_continued'),
    ]], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
      driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: row.secret } },
    });
    try {
      const session = await harness.createSession();
      const turns: (readonly AgentEvent[])[] = [];
      for (const prompt of ['Start the build', 'Wait for the build']) {
        turns.push(await collectOpenCodeTurn(session, openCodeTurn(prompt, String(turns.length + 1)), (request) => select(request, 'once'))
          .then(({ events }) => events, (error: unknown) => assert.fail(`turn ${turns.length + 1} failed: ${error instanceof Error ? error.message : String(error)}`)));
      }
      const [, second] = turns as [readonly AgentEvent[], readonly AgentEvent[]];
      const last = second.at(-1);
      assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
      const items = second.flatMap((event) => ((event.type === 'item.started' || event.type === 'item.completed') && event.payload.itemKind !== 'assistant_message'
        ? [{ type: event.type, kind: event.payload.itemKind, status: event.payload.status, reference: event.providerRefs?.itemId,
          summary: event.payload.itemKind === 'command_execution' ? event.payload.details?.commandSummary ?? '' : undefined }] : []));
      assert.deepEqual(items.map(({ type, kind, status, reference }) => ({ type, kind, status, reference })), [
        { type: 'item.started', kind: 'command_execution', status: 'in_progress', reference: call.id },
        { type: 'item.completed', kind: 'command_execution', status: 'completed', reference: call.id },
      ]);
      for (const { summary } of items) {
        assert.ok(summary !== undefined && summary.length <= AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, `${summary?.length} characters`);
        assert.ok(summary.startsWith('c'.repeat(1_900)), 'the summary is OpenCode\'s command, cut at its raw boundary');
        assert.ok(!summary.includes(row.tail.slice(0, 4)), `no part of the credential: …${summary.slice(-12)}`);
      }
      assert.equal(second.filter((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output')
        .map((event) => (event.type === 'content.delta' ? event.payload.delta : '')).join(''), 'built');
      assert.deepEqual(second.flatMap((event) => (event.type === 'runtime.warning' && event.payload.code.endsWith('_display_altered') ? [event.payload.code] : [])), []);
      assert.equal(second.filter((event) => event.type === 'request.opened').length, row.permission ? 1 : 0);
    } finally {
      await harness.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
