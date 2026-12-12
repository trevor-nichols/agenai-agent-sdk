// ------------------------------------------------------------------------------------------------
//                planGates.test.ts - The plan rows Claude's own dialog gates on the session's modes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId, type AgentRequest } from '@agen-ai/agent-protocol';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';

type Catalog = { revision: number; fields: { key: string; revision: number; options: { optionId: string }[] }[] };

const firstPlanRow = (requests: readonly AgentRequest[]) => {
  const plan = requests.find((request) => request.requestKind === 'approval' && request.subject.kind === 'plan');
  return plan?.requestKind === 'approval' ? plan.options[0]!.label : undefined;
};
const answer = (request: AgentRequest) => request.requestKind !== 'approval' ? undefined
  : approve(request.subject.kind === 'plan' ? 'no' : 'allow-once')(request);

test('a session launched with bypass available offers Claude\'s Bypass Permissions row first', { timeout: 20_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, ['plan-mode', 'plan-mode']);
  const catalog = await instance.configuration!.listConfiguration() as unknown as Catalog;
  const mode = catalog.fields.find((field) => field.key === 'permission_mode')!;
  const bypass = mode.options.find((option) => option.optionId === 'bypassPermissions')!;
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-plan-bypass'), workingDirectory: directory, onBindingCreated: () => undefined,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-plan-bypass-1'), catalogRevision: catalog.revision,
      selections: [{ key: 'permission_mode', fieldRevision: mode.revision, value: { fieldKind: 'single_select', optionId: bypass.optionId } }] },
  });
  const turn = await runTestTurn(session as never, 'Plan it.', answer);
  assert.equal(firstPlanRow(turn.requests), 'Yes, and switch to Bypass Permissions for this session');
  await session.close({ reason: 'shutdown' });
});

test('plan mode Claude entered from auto offers Claude\'s "Yes, and use auto mode" row', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('plan-mode', (events) => {
    const session = events[8]!.message.session_id;
    const status = (permissionMode: string) => ({ kind: 'message', message: { type: 'system', subtype: 'status', status: null, permissionMode, session_id: session } });
    return [...events.slice(0, 9), status('auto'), status('plan'), ...events.slice(9)];
  });
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Plan it.', answer);
  assert.equal(firstPlanRow(turn.requests), 'Yes, and use auto mode');
  await session.close({ reason: 'shutdown' });
});

test('plan mode entered from Claude\'s default offers "Yes, auto-accept edits" first', { timeout: 20_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, ['plan-mode']);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Plan it.', answer);
  assert.equal(firstPlanRow(turn.requests), 'Yes, auto-accept edits');
  await session.close({ reason: 'shutdown' });
});
