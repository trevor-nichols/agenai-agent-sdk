// ------------------------------------------------------------------------------------------------
//                credentialPlantingHolds.test.ts - The credential differential where a held beginning meets a cut, an ending or a turn boundary (D32, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { fieldRecordingPolicy, PLANTED } from './support/planting.js';
import { captured, comparePlanted, cutFragment, PLANTING_SILENCE_MS, replayRoutes, writesOf, type PlantingRun } from './support/plantingReplay.js';
import { openRoute, ROUTES, type PlantingRoute } from './support/plantingRoutes.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_background_child_0001';
/** At least half the credential has streamed when the part is cut or ended (D56). */
const HELD = Math.ceil(PLANTED.length * 0.6);
const part = (sessionID: string, id: string) => ({ sessionID, assistantMessageID: id, ordinal: 0 });
const started = (sessionID: string, id: string): OpenCodeRecordedEvent => ({ event: { type: 'session.text.started', data: part(sessionID, id) } });
const delta = (sessionID: string, id: string, text: string, eventId?: string): OpenCodeRecordedEvent =>
  ({ event: { type: 'session.text.delta', ...(eventId ? { id: eventId } : {}), data: { ...part(sessionID, id), delta: text } } });
const ended = (sessionID: string, id: string, text: string): OpenCodeRecordedEvent =>
  ({ event: { type: 'session.text.ended', data: { ...part(sessionID, id), text } } });
const child = (type: string): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID: CHILD } } });
/** A notice OpenCode sends after the cut, which the application closes the session on. */
const PROBE: OpenCodeRecordedEvent = { event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Cut', message: 'cut point' } } };
/** OpenCode sends no heartbeat while the case runs (Node's longest timer). */
const NO_HEARTBEAT: Partial<OpenCodeScriptedScenario> = { heartbeatMs: 2 ** 31 - 1 };

type Drive = 'turn' | 'two turns' | 'close at the notice';
interface HoldCase {
  readonly name: string;
  /** OpenCode's events, carrying `value` (the credential, or the ordinary value of its length). */
  readonly events: (value: string) => readonly OpenCodeRecordedEvent[];
  readonly scenario?: Partial<OpenCodeScriptedScenario>;
  readonly drive: Drive;
  /** How much of the value had streamed where a cut or an ending left it held. */
  readonly held?: number;
  /** Each turn's outcome, then each error's name, as the application saw them; `attached` on an attached server, where it differs. */
  readonly ends: readonly string[];
  readonly attached?: readonly string[];
}

const CASES: readonly HoldCase[] = [
  { name: 'OpenCode crashing while a part holds most of the credential', drive: 'turn', held: HELD, scenario: { exitAfterEvent: 'evt_held' },
    events: (value) => openCodeSyntheticTurn([started(ROOT, 'msg_crash'), delta(ROOT, 'msg_crash', 'Before the crash: '),
      delta(ROOT, 'msg_crash', value.slice(0, HELD), 'evt_held')]), ends: ['ProviderTurnUncertaintyError'],
    // The application's own server crashed, so the attached instance cannot confirm its session closed when it is disposed.
    attached: ['ProviderTurnUncertaintyError', 'AgentProviderRegistryCleanupError'] },
  { name: 'the event stream dropping while a part holds most of the credential', drive: 'turn', held: HELD,
    events: (value) => openCodeSyntheticTurn([started(ROOT, 'msg_drop'), delta(ROOT, 'msg_drop', 'Before the drop: '),
      delta(ROOT, 'msg_drop', value.slice(0, HELD)), { dropStream: true } as never]), ends: ['ProviderTurnUncertaintyError'] },
  // OpenCode keeps running until the close interrupts it, and confirms the interrupt. An attached session filters this
  // session-less toast (`notices.ts`), so no close comes there mid-turn: the event silence ends its turn, which a heartbeat
  // would restart, and disposal closes the session afterwards.
  { name: 'the application closing the session while a part holds most of the credential (on attach, the event silence ending the turn first)', drive: 'close at the notice', held: HELD,
    scenario: NO_HEARTBEAT,
    events: (value) => [...openCodeSyntheticTurn([started(ROOT, 'msg_close'), delta(ROOT, 'msg_close', 'Before the close: '),
      delta(ROOT, 'msg_close', value.slice(0, HELD)), PROBE]).slice(0, -1),
    // The turn the close cut short ends as the session's stop, its uncertainty the cause (`sessionStop.ts`). On an attached
    // server it ends uncertain at the silence, with no close: nothing of it was the stop's.
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: ROOT } } }], ends: ['OpenCodeProviderSessionError'],
    attached: ['ProviderTurnUncertaintyError'] },
  { name: 'an ended text that rewrites a part holding most of the credential', drive: 'turn', held: HELD,
    events: (value) => openCodeSyntheticTurn([started(ROOT, 'msg_rewrite'), delta(ROOT, 'msg_rewrite', 'Draft with '),
      delta(ROOT, 'msg_rewrite', value.slice(0, HELD)), ended(ROOT, 'msg_rewrite', `Final answer with ${value}, confirmed`)]), ends: ['turn completed'] },
  { name: 'a background subagent\'s part split across the parent-turn boundary inside the credential', drive: 'two turns',
    events: (value) => [
      ...openCodeSyntheticTurn([
        { event: { type: 'session.created', data: { sessionID: CHILD, parentID: ROOT, title: 'Background survey' } } },
        child('session.execution.started'), started(CHILD, 'msg_child'), delta(CHILD, 'msg_child', 'Child says '),
        delta(CHILD, 'msg_child', value.slice(0, 25)),
      ]),
      ...openCodeSyntheticTurn([delta(CHILD, 'msg_child', `${value.slice(25)} done`), ended(CHILD, 'msg_child', `Child says ${value} done`),
        child('session.execution.succeeded')], 'msg_synthetic0002'),
    ], ends: ['turn completed', 'turn completed'] },
];

/** Reads each turn to its end; at the notice, the application closes the session instead. */
async function driveCase(session: AgentProviderSession, drive: Drive, outputs: AgentProviderOutput[], errors: unknown[]): Promise<void> {
  for (const turn of drive === 'two turns' ? ['1', '2'] : ['1']) {
    let closing: Promise<unknown> | undefined;
    await captured(errors, async () => {
      for await (const output of session.startTurn(openCodeTurn('Work', turn)).outputs) {
        outputs.push(output);
        if (drive === 'close at the notice' && output.kind === 'event' && output.event.type === 'runtime.warning'
          && output.event.payload.code === 'opencode_toast_warning') closing ??= Promise.resolve(session.close({ reason: 'shutdown' }));
      }
    });
    await closing;
  }
}

async function replay(hold: HoldCase, policy: boolean, route: PlantingRoute, run: PlantingRun): Promise<ReplayRecord & { ends: readonly string[] }> {
  const recording = fieldRecordingPolicy();
  const diagnostics: ProviderDiagnostic[] = [];
  const errors: unknown[] = [];
  // The runtime admits nothing after an application's close (its contract), so a close reads the driver's own outputs.
  const harness = await openRoute(route, run.key, { events: [hold.events(run.planted)], ...hold.scenario },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...(policy ? { displayPolicy: recording.policy } : {}),
      limits: { eventSilenceMs: PLANTING_SILENCE_MS, serverStartTimeoutMs: 10_000 } }, hold.drive === 'close at the notice');
  const outputs: AgentProviderOutput[] = [];
  const session = await captured(errors, () => harness.createSession());
  if (session) await driveCase(session, hold.drive, outputs, errors);
  const writes = writesOf(harness);
  // A disposal that fails is what the application receives too.
  await captured(errors, () => harness.dispose());
  const ends = [...outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed' ? [`turn ${output.event.payload.outcome}`] : []),
    ...errors.map((error) => (error instanceof Error ? error.name : String(error)))];
  return { public: { outputs: readOutputs(outputs), errors, inputs: recording.inputs(), diagnostics: new Unordered(diagnostics) }, writes, roots: harness.roots, ends };
}

for (const hold of CASES) {
  test(`${hold.name}: publishes and writes what an ordinary value does, and what no credential does, on every route, with and without a display policy`,
    { timeout: 600_000 }, async () => {
      let cases = 0;
      for (const policy of [true, false]) {
        const replays = await replayRoutes((route, run) => replay(hold, policy, route, run));
        for (const [route, planted] of replays) {
          const label = `${hold.name}, ${policy ? 'with' : 'without'} a display policy, ${route}`;
          const ends = route === 'attach' ? hold.attached ?? hold.ends : hold.ends;
          assert.deepEqual([planted.credential.ends, planted.ordinary.ends], [ends, ends], label);
          comparePlanted(label, planted, hold.held === undefined ? {} : { fragments: [cutFragment(hold.held)] });
          cases += 1;
        }
      }
      assert.equal(cases, 14, `${hold.name}: both display settings crossed with every route (${ROUTES.join(', ')})`);
    });
}
