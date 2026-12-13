// ------------------------------------------------------------------------------------------------
//                credentialPlantingScripted.test.ts - The credential differential for paths no recording holds (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { answerRequest } from './support/drives.js';
import { OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeResumableSession, openCodeSelectedConfiguration, openCodeSyntheticTurn,
  openCodeTurn } from './support/harness.js';
import { fieldRecordingPolicy, plantStrings } from './support/planting.js';
import { createPlanter, plantRecording, turnedPositions, type LocationTurn, type PlantedPositions, type Planter } from './support/plantingRecording.js';
import { captured, comparePlanted, KEPT, PASSES, PLANTING_SILENCE_MS, replayRoutes, withoutEvents, writesOf, type PlantingPass,
  type PlantingRun } from './support/plantingReplay.js';
import { openRoute, ROUTES, type PlantingRoute, type RouteHarness } from './support/plantingRoutes.js';
import { publishedView } from './support/publishedView.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_controlled_subagent1';
/** A branch's session id must round-trip as the binding, so it is kept like the bound session's. */
const FORK = 'ses_forked00000001';
const message = (id: string) => ({ sessionID: ROOT, assistantMessageID: id, ordinal: 0 });

/** The inbox id the scripted server answers every steer with, so the entry OpenCode enqueues and delivers keeps it. */
const STEER = 'msg_peer_steer';
/** A steer OpenCode enqueues into `sessionID`'s inbox and its running execution takes. */
const steer = (sessionID: string): readonly OpenCodeRecordedEvent[] => [
  { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID: STEER, item: { type: 'user' } } } },
  { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: STEER } } },
];

/** A subagent the application steers and stops, followed by text OpenCode writes. */
const STEERED: readonly OpenCodeRecordedEvent[] = openCodeSyntheticTurn([
  { event: { type: 'session.created', data: { sessionID: CHILD, parentID: ROOT, title: 'Count slowly' } } },
  { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
  { event: { type: 'session.text.started', data: message('msg_before_steer') } },
  { event: { type: 'session.text.ended', data: { ...message('msg_before_steer'), text: 'Counting' } } },
  ...steer(CHILD),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: CHILD } } },
  { event: { type: 'session.text.started', data: message('msg_after_steer') } },
  { event: { type: 'session.text.ended', data: { ...message('msg_after_steer'), text: 'Steered and stopped' } } },
]);
/** A root turn the application steers after its first item, followed by text OpenCode writes. */
const TURN_STEERED: readonly OpenCodeRecordedEvent[] = openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: message('msg_before_steer') } },
  { event: { type: 'session.text.ended', data: { ...message('msg_before_steer'), text: 'Counting up' } } },
  ...steer(ROOT),
  { event: { type: 'session.text.started', data: message('msg_after_steer') } },
  { event: { type: 'session.text.ended', data: { ...message('msg_after_steer'), text: 'Counting down too' } } },
]);
const MESSAGES = [{ id: 'msg_turn_one', type: 'user' }, { id: 'msg_answer_one', type: 'assistant' }, { id: 'msg_turn_two', type: 'user' },
  { id: 'msg_answer_two', type: 'assistant' }];
const TWO_TURNS = [...openCodeSyntheticTurn([], 'msg_turn_one'), ...openCodeSyntheticTurn([], 'msg_turn_two')];

type Drive = (harness: RouteHarness, session: AgentProviderSession, outputs: AgentProviderOutput[], results: unknown[]) => Promise<void>;

/** Steers the turn after its first item. */
const steeringTurn: Drive = async (_harness, session, outputs, results) => {
  const execution = session.startTurn(openCodeTurn('Count'));
  let steered: Promise<unknown> | undefined;
  for await (const output of execution.outputs) {
    outputs.push(output);
    if (output.kind !== 'event' || output.event.type !== 'item.completed' || steered || session.steering.kind !== 'supported') continue;
    steered = Promise.resolve(session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Also count down' }] }))
      .catch((error: unknown) => error);
  }
  results.push(await steered);
};

/** Steers and stops the subagent once it runs. */
const steering: Drive = async (_harness, session, outputs, results) => {
  const execution = session.startTurn(openCodeTurn('Delegate'));
  const controls: Promise<unknown>[] = [];
  for await (const output of execution.outputs) {
    outputs.push(output);
    if (output.kind !== 'event') continue;
    if (output.event.type === 'request.opened') results.push((await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) })).status);
    const collaboration = session.collaboration;
    if (output.event.type !== 'collaboration.updated' || output.event.payload.node.status !== 'running' || collaboration.kind !== 'supported') continue;
    const { collaborationId } = output.event.payload.node;
    controls.push((async () => [
      await collaboration.controlCollaboration({ control: { action: 'steer', collaborationId, parts: [{ type: 'text', text: 'Count faster' }] } }),
      await collaboration.controlCollaboration({ control: { action: 'stop', collaborationId, reason: 'user_requested' } }),
    ])().catch((error: unknown) => error));
  }
  results.push(...await Promise.all(controls));
};

/** Two turns, a branch through the first by its published anchor, and OpenCode's revert operations. */
const forking: Drive = async (harness, session, outputs, results) => {
  const anchors: string[] = [];
  for (const turn of ['1', '2']) {
    for await (const output of session.startTurn(openCodeTurn('Work', turn)).outputs) {
      outputs.push(output);
      if (output.kind === 'event' && output.event.type === 'turn.completed') anchors.push(String(output.event.providerRefs?.historyAnchor));
    }
  }
  const branching = harness.instance.adapter.branching;
  if (branching.kind === 'through_turn') {
    const branched = await Promise.resolve(branching.branchSession({ sessionId: parseAgentSessionId('opencode-branch-1'), workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined,
      source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(ROOT) },
        throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchors[0]!) } } }));
    results.push(branched.binding);
    await branched.close({ reason: 'idle' });
  }
  for (const operationId of ['revert-last-turn', 'revert-last-turn', 'undo-revert', 'revert-last-turn', 'keep-revert']) {
    if (session.operations.kind !== 'supported') break;
    results.push(await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`operation-${results.length}`),
      invocation: { invocationId: parseAgentOperationInvocationId(`invoke-${results.length}`), operationId: parseAgentOperationId(operationId),
        expectedRevision: 1, values: [] }, onOutput: (output) => { outputs.push(output); } }));
  }
};

/**
 * Each path by name, with what its replay covers: the strings planted at their start, middle and end in each pass on the
 * first location turn (the listed messages included), each turn's outcome, and what each answer, control and operation
 * returned. No script streams deltas. `kept`: ids the scripted server hands out itself, which the events naming them must keep.
 */
const SCRIPTS: readonly Readonly<{ name: string; events: readonly OpenCodeRecordedEvent[]; drive: Drive; kept: readonly string[];
  scenario: (planter: Planter, skip: ReadonlySet<string>) => Partial<OpenCodeScriptedScenario>;
  text: PlantedPositions; all: PlantedPositions; turns: readonly string[]; results: readonly unknown[] }>[] = [
  { name: 'steering a turn', events: TURN_STEERED, drive: steeringTurn, kept: [STEER], scenario: () => ({ steered: true }),
    text: [2, 4, 3], all: [4, 4, 3], turns: ['completed'], results: ['delivered'] },
  { name: 'steering and stopping a subagent', events: STEERED, drive: steering, kept: [STEER], scenario: () => ({ steered: true }),
    text: [8, 3, 4], all: [10, 3, 4], turns: ['completed'], results: [['running', 'canceled']] },
  // A message's type is the filter the provider sends OpenCode (`?type=user`), so it stays OpenCode's.
  { name: 'a branch through a turn by its history anchor, and OpenCode\'s revert', events: TWO_TURNS, drive: forking, kept: [FORK],
    scenario: (planter, skip) => ({ sessions: openCodeResumableSession(), forkSessionId: FORK,
      messages: { [ROOT]: plantStrings(MESSAGES, (key) => key !== 'type' && !skip.has(key), '', planter.place, KEPT) as typeof MESSAGES } }),
    text: [6, 4, 0], all: [8, 4, 0], turns: ['completed', 'completed'], results: ['binding', 'completed', 'completed', 'completed', 'completed', 'completed'] },
];

/** What an answer, control or operation returned, as a status, an error's reason, or the binding a branch made. */
const outcome = (result: unknown): unknown => {
  if (result instanceof Error) return `error ${String((result as { reasonCode?: unknown }).reasonCode ?? result.name)}`;
  if (Array.isArray(result)) return result.map(outcome);
  const status = (result as { status?: unknown } | null)?.status;
  return typeof status === 'string' ? status : typeof result === 'object' && result !== null && 'conversationId' in result ? 'binding' : result;
};

async function replay(script: (typeof SCRIPTS)[number], pass: PlantingPass, turn: LocationTurn, route: PlantingRoute,
  run: PlantingRun): Promise<ReplayRecord & { coverage: unknown }> {
  const recording = fieldRecordingPolicy();
  const errors: unknown[] = [];
  const kept = new Set([...KEPT, ...script.kept]);
  const planter = createPlanter(run.planted, turn);
  const { events } = plantRecording(script.events, pass.skip, planter, kept);
  const harness = await openRoute(route, run.key, { events: [events], planted: run.planted, ...script.scenario(planter, pass.skip) },
    { ...(pass.policy ? { displayPolicy: recording.policy } : {}), limits: { eventSilenceMs: PLANTING_SILENCE_MS } });
  try {
    const outputs: AgentProviderOutput[] = [];
    const results: unknown[] = [];
    const session = await captured(errors, () => harness.createSession());
    if (session) await captured(errors, () => script.drive(harness, session, outputs, results));
    const view = session ? withoutEvents(await publishedView(session, outputs, { errors })) : null;
    const turns = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed' ? [output.event.payload.outcome] : []);
    return { public: { outputs: readOutputs(outputs), results: new Unordered(results), view, errors, inputs: recording.inputs() },
      writes: writesOf(harness), roots: harness.roots,
      coverage: { positions: planter.positions(), turns, results: results.map(outcome), errors } };
  } finally {
    await harness.dispose();
  }
}

for (const script of SCRIPTS) {
  test(`${script.name}, with a credential planted at the start, middle and end of every string field OpenCode sends, publishes and writes `
    + 'what an ordinary value does, and what no credential does, on every route', { timeout: 600_000 }, async () => {
    let cases = 0;
    for (const pass of PASSES) {
      for (const turn of [0, 1, 2] as const) {
        for (const [route, replays] of await replayRoutes((route, run) => replay(script, pass, turn, route, run))) {
          const label = `${script.name}, ${pass.name}, location turn ${turn}, ${route}`;
          assert.deepEqual(replays.credential.coverage, { positions: turnedPositions(script[pass.id], turn), turns: script.turns, results: script.results,
            errors: [] }, label);
          comparePlanted(label, replays);
          cases += 1;
        }
      }
    }
    assert.equal(cases, 42, `${script.name}: every pass and location turn crossed with every route (${ROUTES.join(', ')})`);
  });
}
