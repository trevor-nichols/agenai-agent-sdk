// ------------------------------------------------------------------------------------------------
//                flowModel.test.ts - The flow control against a model of it, at every pause point (checklist 4, 5)
// ------------------------------------------------------------------------------------------------
// The model: ingress reads every frame Claude Code wrote, whatever the reader does; the router routes
// frames in order while the turn's unread outputs are under the output capacity, and pauses there. A turn
// of K notices (one output each) then a result: a reader that has read p outputs leaves the result
// unrouted exactly when the notices it has not read reach the capacity c. Enumerated over c in 1..3 and
// every pause point, each control is applied while the reader is paused: it settles promptly with what the
// model predicts (while the router is paused steering is refused as unread and an interrupt is accepted;
// once the result is routed both find no running turn; a configuration change and an environment read
// complete; close settles); then the reader drains and sees every notice once, in order, before the one
// turn.completed, which Claude's own result decides, close included.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { pool } from './support/credentialRuns.js';
import { openDriverInstance, sessionConfiguration } from './support/harness.js';
import { editedRecording, type RecordedEvent } from './support/recordings.js';

const NOTICES = 5;
const CAPACITIES = [1, 2, 3] as const;
const CONTROLS = ['none', 'steer', 'interrupt', 'configuration', 'environment', 'close'] as const;
type Control = (typeof CONTROLS)[number];

/** The model's state when the reader pauses after `read` outputs (turn.started first) with output capacity `capacity`. */
function model(capacity: number, read: number) {
  return { paused: NOTICES - (read - 1) >= capacity };
}

/** The prompt, its lifecycle and Claude's init, then the notices, then the recorded result. */
const fixture = editedRecording('structured-output', (events) => {
  const session = events[7]!.message.session_id as string;
  const notices: RecordedEvent[] = Array.from({ length: NOTICES }, (_, index) => ({ kind: 'message', message: { type: 'system',
    subtype: 'informational', content: `notice ${index}`, session_id: session, uuid: `00000000-0000-4000-8000-${String(900 + index).padStart(12, '0')}` } }));
  return [...events.slice(0, 3), ...events.slice(5, 8), ...notices, events[38]!, events[39]!];
});

const noticesOf = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'runtime.warning'
  && (event.payload as { code: string }).code === 'claude_code_informational').map((event) => (event.payload as { message: string }).message);

const within = <Result>(work: Promise<Result>, ms = 1_500) => Promise.race([work,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the control waited on the paused reader')), ms))]);

async function run(t: Parameters<typeof openDriverInstance>[0], capacity: number, read: number, control: Control) {
  const { instance, directory, sdk } = await openDriverInstance(t, [fixture], { limits: { outputCapacity: capacity, interruptGraceMs: 200 } });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-flow-model'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  const turnId = parseAgentTurnId('turn-1');
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  const events: AgentEvent[] = [];
  const take = (next: IteratorResult<AgentProviderOutput>) => { if (!next.done && next.value.kind === 'event') events.push(next.value.event); return !next.done; };
  for (let index = 0; index < read; index += 1) take(await reader.next());
  // Ingress reads on while the reader is paused: every frame the scripted Claude Code wrote is pulled.
  let pulled = -1;
  while ((sdk.received.pulled[0] ?? 0) !== pulled) {
    pulled = sdk.received.pulled[0] ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let outcome: unknown;
  if (control === 'steer' && session.steering.kind === 'supported') {
    outcome = await within(Promise.resolve(session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also.' }] })));
  } else if (control === 'interrupt' && session.interruption.kind === 'supported') {
    outcome = await within(Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' })));
  } else if (control === 'configuration' && session.configuration.kind === 'selectable') {
    const port = session.configuration;
    const catalog = await within(Promise.resolve(port.listConfiguration()));
    const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
    outcome = await within(Promise.resolve(port.applyConfigurationSelection({ selection: { key: 'permission_mode', expectedCatalogRevision: catalog.revision,
      expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } } as never })));
  } else if (control === 'environment' && session.environment.kind !== 'unsupported') {
    outcome = await within(Promise.resolve(session.environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'session' } as never)));
  } else if (control === 'close') {
    outcome = await within(Promise.resolve(session.close({ reason: 'shutdown' })).then(() => 'closed'));
  }
  while (take(await reader.next()));
  if (control !== 'close') await session.close({ reason: 'shutdown' });
  return { events, outcome, pulled, total: fixture.events.filter((event) => event.kind === 'message').length };
}

test('the flow control matches its model at every pause point, capacity 1 to 3, under every control', { timeout: 300_000 }, async (t) => {
  const cases = CAPACITIES.flatMap((capacity) => Array.from({ length: NOTICES + 1 }, (_, index) => index + 1)
    .flatMap((read) => CONTROLS.map((control) => ({ capacity, read, control }))));
  const failures: string[] = [];
  await pool(cases, 8, async ({ capacity, read, control }) => {
    const label = `capacity ${capacity}, paused after ${read} output(s), ${control}`;
    try {
      const expected = model(capacity, read);
      const { events, outcome, pulled, total } = await run(t, capacity, read, control);
      if (pulled !== total) failures.push(`${label}: ingress read ${pulled} of ${total} frames while the reader was paused`);
      const status = (outcome as { status?: string } | undefined)?.status;
      const code = (outcome as { error?: { code?: string } } | undefined)?.error?.code;
      const expect = (want: string) => { if (`${status}/${code}` !== want) failures.push(`${label}: ${control} ${status}/${code} instead of ${want}`); };
      if (control === 'steer') expect(expected.paused ? 'rejected/claude_code_steering_unread' : 'rejected/claude_code_turn_not_running');
      if (control === 'interrupt') expect(expected.paused ? 'accepted/undefined' : 'failed/claude_code_turn_not_running');
      if (control === 'configuration' && status !== 'completed') failures.push(`${label}: configuration ${status}`);
      if (control === 'close' && outcome !== 'closed') failures.push(`${label}: close did not settle`);
      const notices = noticesOf(events);
      if (JSON.stringify(notices) !== JSON.stringify(Array.from({ length: NOTICES }, (_, index) => `notice ${index}`))) {
        failures.push(`${label}: notices ${JSON.stringify(notices)}`);
      }
      const completions = events.filter((event) => event.type === 'turn.completed');
      if (completions.length !== 1 || events.at(-1)?.type !== 'turn.completed') failures.push(`${label}: ${completions.length} turn.completed, last ${events.at(-1)?.type}`);
      // Claude Code already wrote its result, so every exit routes it, close's drain included, and the result decides.
      const settled = (completions[0]?.payload as { outcome?: string } | undefined)?.outcome;
      if (settled !== 'completed') failures.push(`${label}: turn ${String(settled)} instead of completed`);
    } catch (error) {
      failures.push(`${label}: ${(error as Error).message}`);
    }
  });
  for (const failure of failures.slice(0, 30)) process.stdout.write(`FLOW MODEL FAILURE ${failure}\n`);
  assert.equal(cases.length, CAPACITIES.length * (NOTICES + 1) * CONTROLS.length);
  assert.deepEqual(failures, []);
});

test('the model itself: the result stays unrouted exactly while the unread notices reach the capacity', () => {
  assert.deepEqual(CAPACITIES.map((capacity) => Array.from({ length: NOTICES + 1 }, (_, index) => model(capacity, index + 1).paused)), [
    [true, true, true, true, true, false],
    [true, true, true, true, false, false],
    [true, true, true, false, false, false],
  ]);
});
