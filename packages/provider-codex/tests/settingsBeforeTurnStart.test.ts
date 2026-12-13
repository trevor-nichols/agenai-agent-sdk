// ------------------------------------------------------------------------------------------------
//                settingsBeforeTurnStart.test.ts - A stop or close while a turn's settings settle, before its turn/start, for every setting kind - Dependencies: fixesProbedInstance, testing
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import { CODEX_CONFIGURATION_UNREAD } from '../src/node/client/ownConfiguration.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './support/turnPlanCodex.js';

const THREAD = 'thread-before-turn-start';

/** Each kind of setting a turn/start carries: a member's choice, or the plan mode the turn asks for. */
const KINDS = [
  { kind: 'approval policy', key: 'approval_policy', option: 'never', param: 'approvalPolicy' },
  { kind: 'approvals reviewer', key: 'approvals_reviewer', option: 'auto_review', param: 'approvalsReviewer' },
  { kind: 'model', key: 'model', option: 'gpt-6-luna', param: 'model' },
  { kind: 'reasoning effort', key: 'reasoning_effort', option: 'high', param: 'effort' },
  { kind: 'reasoning effort, on a thread with none of its own', key: 'reasoning_effort', option: 'high', param: 'effort', effort: null },
  { kind: 'permission profile', key: 'permission_profile', option: ':workspace', param: 'permissions' },
  { kind: 'plan mode', param: 'collaborationMode' },
] as const;

/** While `settings.turn` settles its proposal, or from the clock while the turn builds its warnings. */
const MOMENTS = ['while the settings settle', 'while the warnings are built'] as const;
type Action = 'stop' | 'stop with a signal' | 'close';

type Kind = (typeof KINDS)[number];
const chosen = (kind: Kind, params: CodexJsonObject) => kind.param === 'collaborationMode'
  ? (params.collaborationMode as CodexJsonObject | undefined)?.mode : params[kind.param];

function afterMicrotasks(remaining: number, callback: () => void): void {
  if (remaining === 0) callback();
  else queueMicrotask(() => afterMicrotasks(remaining - 1, callback));
}

async function beforeTurnStart(t: TestContext, kind: Kind, moment: (typeof MOMENTS)[number], action: Action) {
  const traffic: string[] = [];
  const starts: CodexJsonObject[] = [];
  const reasons: string[] = [];
  let onAuthorityRead: (() => void) | undefined;
  let onClockRead: (() => void) | undefined;
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('method' in message) || !('id' in message)) return;
      const { id, method } = message;
      if (method === 'thread/start') {
        codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'gpt-6.1-sol',
          reasoningEffort: 'effort' in kind ? kind.effort : 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null } } });
      } else if (method === 'config/read') {
        // Codex's configuration unread, so the opening's first turn carries a warning to build.
        if (moment === 'while the warnings are built') codex.push({ id, error: { code: -32603, message: 'configuration unavailable' } });
        else codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } });
      } else if (method === 'collaborationMode/list') {
        codex.push({ id, result: { data: [PLAN_PRESET, DEFAULT_PRESET] } });
      } else if (method === 'turn/start') {
        traffic.push(method);
        starts.push((message.params ?? {}) as CodexJsonObject);
        const turn = { id: `native-${starts.length}`, items: [], status: 'inProgress' };
        codex.push({ id, result: { turn } });
        codex.push({ method: 'turn/started', params: { threadId: THREAD, turn } });
        codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'completed' } } });
      } else if (method === 'thread/settings/update' || method === 'turn/interrupt') {
        traffic.push(method);
        codex.push({ id, result: {} });
      } else codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    }),
    options: {
      environmentAuthority() { onAuthorityRead?.(); return 'fixed'; },
      now() { onClockRead?.(); return new Date(); },
      onDiagnostic: (diagnostic) => { reasons.push(diagnostic.reasonCode); },
      limits: { requestTimeoutMs: 1_000 },
    },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, onBindingCreated() {},
    configuration: codexTestConfiguration('before-turn-start', 'key' in kind ? { [kind.key]: 'codex-default' } : {}),
  });
  if ('key' in kind) await applySelection(session, kind.key, kind.option);
  const interactionMode = kind.param === 'collaborationMode' ? 'plan' : 'default';
  const turnId = parseAgentTurnId('before-turn-start');
  const acted = Promise.withResolvers<unknown>();
  const act = () => {
    traffic.push(action === 'close' ? 'close' : 'stop');
    assert.equal(session.interruption.kind, 'supported');
    const done = action === 'close' ? session.close({ reason: 'other' })
      : session.interruption.interruptTurn({ turnId, reason: 'user_requested', ...(action === 'stop with a signal' ? { signal: new AbortController().signal } : {}) });
    void Promise.resolve(done).then(acted.resolve, acted.reject);
  };
  let checks = 0;
  onAuthorityRead = () => {
    // The second read checks the environment after the input is verified, just before the settings proposal.
    if (++checks !== 2) return;
    onAuthorityRead = undefined;
    if (moment === 'while the settings settle') afterMicrotasks(3, act);
    else onClockRead = () => {
      if (!new Error().stack?.includes('at context (')) return;
      onClockRead = undefined;
      act();
    };
  };
  const first = session.startTurn({ turnId, parts: [{ type: 'text', text: 'Stop this prompt.' }], interactionMode });
  const outcome = await settleWithin(Array.fromAsync(first.outputs).then(() => 'completed', (error: Error) => error.name), 'the first turn to settle');
  await settleWithin(acted.promise, 'the stop or close to settle');
  const before = [...traffic];
  if (action === 'close') return { outcome, before, notApplied: reasons.includes('codex_settings_not_applied') };
  // After a plan turn that never started, the next turn runs in the default mode and has no plan to return from.
  const next = await settleWithin(Array.fromAsync(session.startTurn({
    turnId: parseAgentTurnId('next'), parts: [{ type: 'text', text: 'Keep this prompt.' }], interactionMode: 'default',
  }).outputs), 'the next turn to settle');
  const warnings = next.flatMap((output) => output.kind === 'event' && (output.event as AgentEvent).type === 'runtime.warning'
    ? [(output.event as Extract<AgentEvent, { type: 'runtime.warning' }>).payload.code] : []);
  return { outcome, before, carried: starts.map((params) => chosen(kind, params)), unreadWarned: warnings.includes(CODEX_CONFIGURATION_UNREAD) };
}

for (const kind of KINDS) {
  for (const moment of MOMENTS) {
    test(`a stop ${moment}, before turn/start, sends nothing and leaves the ${kind.kind} ${'option' in kind ? 'for the next turn' : 'unheld'}`, async (t) => {
      for (const action of ['stop', 'stop with a signal'] as const) {
        const run = await beforeTurnStart(t, kind, moment, action);
        assert.deepEqual(run, {
          outcome: 'ProviderTurnNotStartedError', before: ['stop'], carried: ['option' in kind ? kind.option : undefined],
          unreadWarned: moment === 'while the warnings are built',
        }, action);
      }
    });
    test(`a close ${moment}, before turn/start, sends nothing at all, so the ${kind.kind} has nothing to return${'key' in kind ? ', and reports the choice not applied' : ''}`, async (t) => {
      assert.deepEqual(await beforeTurnStart(t, kind, moment, 'close'), { outcome: 'ProviderTurnNotStartedError', before: ['close'], notApplied: 'key' in kind });
    });
  }
}

// ------------------------------------------------------------------------------------------------
//                What a Stopped Turn Took, and a turn/start Never Written
// ------------------------------------------------------------------------------------------------

/** A session whose Codex reports `reported` on its thread, and exits after answering `exitAfter` once. */
async function scriptedSession(t: TestContext, reported: CodexJsonObject, exitAfter?: string) {
  const starts: CodexJsonObject[] = [];
  let exited = false;
  const clock: { read?: () => void } = {};
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('method' in message) || !('id' in message)) return;
      const { id, method } = message;
      if (method === 'thread/start' || method === 'thread/resume') {
        codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'gpt-6.1-sol',
          reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null }, ...reported } });
      } else if (method === 'config/read') {
        codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } });
      } else if (method === 'collaborationMode/list') {
        codex.push({ id, result: { data: [PLAN_PRESET, DEFAULT_PRESET] } });
      } else if (method === 'turn/start') {
        starts.push((message.params ?? {}) as CodexJsonObject);
        const turn = { id: `native-${starts.length}`, items: [], status: 'inProgress' };
        codex.push({ id, result: { turn } });
        codex.push({ method: 'turn/started', params: { threadId: THREAD, turn } });
        codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'completed' } } });
      } else codex.push({ id, result: method === 'thread/settings/update' || method === 'turn/interrupt' ? {} : { userAgent: 'codex_cli_rs/0.167.2' } });
      if (method === exitAfter && !exited) {
        exited = true;
        codex.exit(1);
      }
    }),
    options: { now() { clock.read?.(); return new Date(); }, limits: { requestTimeoutMs: 1_000 } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, onBindingCreated() {}, configuration: codexTestConfiguration('before-turn-start', { approval_policy: 'codex-default' }),
  });
  const run = (name: string, interactionMode: 'default' | 'plan' = 'default') => settleWithin(Array.fromAsync(session.startTurn({
    turnId: parseAgentTurnId(name), parts: [{ type: 'text', text: 'Go on.' }], interactionMode,
  }).outputs).then((outputs) => outputs, (error: Error) => error.name), `the ${name} turn to settle`);
  return { session, starts, clock, run };
}

const warningCodes = (outputs: unknown) => (Array.isArray(outputs) ? outputs : []).flatMap((output) => output.kind === 'event'
  && output.event.type === 'runtime.warning' ? [output.event.payload.code as string] : []);

test('a stop while the warnings are built gives back the notice that a setting stays as Codex holds it: the next turn says it', async (t) => {
  // Codex reports the approval policy in a form the provider cannot read, so Codex default cannot return it.
  const { session, clock, run } = await scriptedSession(t, { approvalPolicy: { futureForm: { review: 'always' } } });
  await applySelection(session, 'approval_policy', 'never');
  assert.ok(Array.isArray(await run('chosen')));
  await applySelection(session, 'approval_policy', 'codex-default');
  const turnId = parseAgentTurnId('stopped');
  clock.read = () => {
    if (!new Error().stack?.includes('at context (')) return;
    clock.read = undefined;
    assert.equal(session.interruption.kind, 'supported');
    void Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' }));
  };
  const stopped = await settleWithin(Array.fromAsync(session.startTurn({ turnId, parts: [{ type: 'text', text: 'Stop.' }], interactionMode: 'default' }).outputs)
    .then(() => 'completed', (error: Error) => error.name), 'the stopped turn to settle');

  assert.deepEqual({ stopped, next: warningCodes(await run('next')) }, { stopped: 'ProviderTurnNotStartedError', next: ['codex_default_not_restored'] });
});

test('a turn/start Codex never received, its process gone, keeps the member\'s selection for the next turn', async (t) => {
  const { session, starts, run } = await scriptedSession(t, {}, 'collaborationMode/list');
  await applySelection(session, 'approval_policy', 'never');
  const first = await run('lost-process', 'plan');
  await run('next');

  assert.deepEqual({ first: Array.isArray(first) ? 'completed' : first, carried: starts.map(({ approvalPolicy }) => approvalPolicy) },
    { first: 'CodexAppServerProcessTransportError', carried: ['never'] });
});

test('a choice no request carried is not sent by the close\'s restore, which reports it not applied; a choice after the close begins is refused', async (t) => {
  const traffic: string[] = [];
  const reasons: string[] = [];
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('method' in message) || !('id' in message)) return;
      const { id, method } = message;
      if (method === 'thread/start') {
        codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'gpt-6.1-sol',
          reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null } } });
      } else if (method === 'config/read') {
        codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } });
      } else {
        if (method === 'turn/start' || method === 'thread/settings/update') traffic.push(method);
        codex.push({ id, result: method === 'thread/settings/update' ? {} : { userAgent: 'codex_cli_rs/0.167.2' } });
      }
    }),
    options: { onDiagnostic: (diagnostic) => { reasons.push(diagnostic.reasonCode); }, limits: { requestTimeoutMs: 1_000 } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, onBindingCreated() {}, configuration: codexTestConfiguration('close-choice', { approval_policy: 'codex-default' }),
  });
  await applySelection(session, 'approval_policy', 'never');
  const closing = session.close({ reason: 'other' });
  const late = await applySelection(session, 'reasoning_effort', 'high').then(() => 'applied', (error: Error) => error.message);
  await settleWithin(closing, 'the session to close');

  assert.deepEqual({ traffic, late, notApplied: reasons.filter((reason) => reason === 'codex_settings_not_applied').length },
    { traffic: [], late: 'Codex provider session is closed.', notApplied: 1 });
});
