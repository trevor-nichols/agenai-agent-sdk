// ------------------------------------------------------------------------------------------------
//                publishedObservations.test.ts - A published node comes back exactly as published (D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { AgentCollaborationNode, AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_WARNING_WITHHELD_MESSAGE } from '../src/node/constants.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const CHILD = 'ses_published_child01';
const LATE = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
const child = (type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID: CHILD, ...data } } });
const toolCall = (id: string): OpenCodeRecordedEvent[] => [
  child('session.tool.input.started', { id, assistantMessageID: `msg_${id}`, name: 'read' }),
  child('session.tool.called', { id, assistantMessageID: `msg_${id}`, input: { filePath: 'notes.txt' }, executed: true }),
  child('session.tool.success', { id, assistantMessageID: `msg_${id}`, content: [{ type: 'text', text: 'notes' }], metadata: {}, executed: true }),
];
/** OpenCode names the sign-in variable only now, then sends one more event, on which the provider says what it learned. */
const learned: readonly OpenCodeRecordedEvent[] = [{ pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
  { pauseMs: 200 } as never, { event: { type: 'tui.toast.show', data: { variant: 'info', message: 'Catalog refreshed' } } }];

const nodesOf = (events: readonly AgentEvent[]) => events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node] : []));
const told = (events: readonly AgentEvent[]) => events.flatMap((event) => (event.type === 'runtime.warning'
  && event.payload.code.startsWith('opencode_credential_learned_after_')
  ? [`${event.payload.code} ${event.payload.context?.component}/${event.payload.context?.operation}: ${event.payload.message}`] : []));

async function twoTurns(secret: string, first: readonly OpenCodeRecordedEvent[], second: readonly OpenCodeRecordedEvent[],
  displayPolicy?: ProviderDisplayPolicy) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-published-')));
  const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn(first, 'msg_published_first'),
    ...openCodeSyntheticTurn(second, 'msg_published_next')]], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
    ...(displayPolicy ? { options: { displayPolicy } } : {}),
  });
  try {
    const session = await harness.createSession();
    if (session.collaboration.kind !== 'supported') throw new Error('unreachable');
    const { collaboration } = session;
    const inspect = (node: AgentCollaborationNode) => Promise.resolve(collaboration.controlCollaboration({ control: { action: 'inspect',
      collaborationId: node.collaborationId } })).then((shown) => shown, (error: unknown) => (error instanceof Error ? error.name : String(error)));
    const turn = (prompt: string, id: string) => collectOpenCodeTurn(session, openCodeTurn(prompt, id))
      .then(({ events }) => events, (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)));
    const one = await turn('Delegate', '1');
    assert.ok(typeof one !== 'string', `turn 1 failed: ${one}`);
    const afterOne = await inspect(nodesOf(one).at(-1)!);
    const two = await turn('Continue', '2');
    assert.ok(typeof two !== 'string', `turn 2 failed after inspect: ${two}`);
    const afterTwo = await inspect(nodesOf(one).at(-1)!);
    return { one, two, afterOne, afterTwo };
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

test('a credential learned after a running subagent\'s progress was published: inspect returns the node exactly as published, the '
  + 'application is told, and the next observation has it replaced', { timeout: 60_000 }, async () => {
  // `tool call`, with its space, is in the progress OpenCode's node shows and in no structural value (`dynamic_tool_call`).
  const { one, two, afterOne } = await twoTurns('tool call', [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Builder' }), child('session.execution.started'), ...toolCall('call_first'),
    ...learned,
  ], [...toolCall('call_second'), child('session.execution.succeeded')]);
  const published = nodesOf(one).at(-1)!;
  assert.equal(published.progress, '1 tool call');
  assert.deepEqual(afterOne, published, 'inspect returns the published state: progress, outcome and timestamp');
  assert.deepEqual(told(one), [`opencode_credential_learned_after_publication ${published.collaborationId}/progress: A credential became known `
    + `after OpenCode's subagent ${published.collaborationId} published its progress, which stays as published; its next update has the `
    + 'credential replaced.']);
  const next = nodesOf(two).filter((node) => node.collaborationId === published.collaborationId);
  assert.deepEqual(next.map((node) => node.progress), ['2 [REDACTED]s', '2 [REDACTED]s']);
  assert.ok(next.every((node) => node.title === 'Builder' && Date.parse(node.updatedAt) > Date.parse(published.updatedAt)));
  assert.equal(two.at(-1)?.type === 'turn.completed' ? two.at(-1)?.type : undefined, 'turn.completed');
});

test('a credential learned after an errored subagent\'s failure was published: inspect returns it exactly as published, before and '
  + 'after the next turn, and the application is told', { timeout: 60_000 }, async () => {
  const { one, two, afterOne, afterTwo } = await twoTurns('reported', [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Builder' }), child('session.execution.started'),
    child('session.execution.failed', { error: { type: 'provider' } }), ...learned,
  ], []);
  const published = nodesOf(one).at(-1)!;
  assert.equal(published.outcome?.kind === 'failed' ? published.outcome.error.message : undefined, 'The OpenCode subagent reported a failure.');
  assert.deepEqual(afterOne, published);
  assert.deepEqual(afterTwo, published);
  assert.deepEqual(told(one), [`opencode_credential_learned_after_publication ${published.collaborationId}/outcome: A credential became known `
    + `after OpenCode's subagent ${published.collaborationId} published its outcome, which the protocol keeps as first published.`]);
  assert.equal(two.at(-1)?.type, 'turn.completed');
});

test('a subagent\'s outcome published in one turn stays as first published when the next turn\'s tool call updates the node after a '
  + 'credential in it was learned', { timeout: 60_000 }, async () => {
  const { one, two, afterTwo } = await twoTurns('reported', [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Builder' }), child('session.execution.started'),
    child('session.execution.failed', { error: { type: 'provider' } }), ...learned,
  ], toolCall('call_after_failure'));
  const published = nodesOf(one).at(-1)!;
  const later = nodesOf(two).filter((node) => node.collaborationId === published.collaborationId);
  assert.ok(later.length > 0, 'the tool call updates the failed node');
  assert.ok(later.every((node) => isDeepStrictEqual(node.outcome, published.outcome)), 'every later observation keeps the outcome as first published');
  assert.deepEqual(afterTwo && typeof afterTwo !== 'string' ? afterTwo.outcome : afterTwo, published.outcome);
  assert.equal(two.at(-1)?.type, 'turn.completed');
});

/** A policy that refuses only a late-credential warning's prose about `field`: the fallback keeps the warning's target. */
const refusing = (field: string): ProviderDisplayPolicy => (value) => {
  if (value.includes(`published its ${field}`)) throw new Error('refused');
  return value;
};

test('a late-publication warning whose prose the policy refuses keeps its code, node and field, only the prose withheld', { timeout: 60_000 }, async () => {
  const { one } = await twoTurns('tool call', [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Builder' }), child('session.execution.started'), ...toolCall('call_first'),
    ...learned,
  ], [child('session.execution.succeeded')], refusing('progress'));
  const published = nodesOf(one).at(-1)!;
  assert.deepEqual(told(one), [`opencode_credential_learned_after_publication ${published.collaborationId}/progress: ${OPENCODE_WARNING_WITHHELD_MESSAGE}`]);
});

test('a late-identity warning whose prose the policy refuses keeps its code, node and field, only the prose withheld', { timeout: 60_000 }, async () => {
  const { one } = await twoTurns('Builders', [
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Builders' }), child('session.execution.started'), ...learned,
  ], [child('session.execution.succeeded')], refusing('title'));
  const published = nodesOf(one).at(-1)!;
  assert.ok(told(one).includes(`opencode_credential_learned_after_identity ${published.collaborationId}/title: ${OPENCODE_WARNING_WITHHELD_MESSAGE}`),
    told(one).join('\n'));
});
