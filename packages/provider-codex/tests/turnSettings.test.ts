// ------------------------------------------------------------------------------------------------
//                turnSettings.test.ts - Which setting writes Codex owns after each turn outcome - Dependencies: codexHarness, fixesProbedInstance, turnSettingsSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import {
  applySelection,
  codexInstance,
  openSession,
  runTurn as runCatalogTurn,
  warnings,
} from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance, type MaterializedProbedCodexInstance } from './support/fixesProbedInstance.js';
import { codexCatalogConfiguration, codexTestConfiguration } from './support/testConfiguration.js';
import {
  completedTurn, projectConfiguration, resumedWithProjectConfiguration, runTurn, scriptedSession, sent, sessionProcesses, UNREADABLE,
  type ConfigReadAnswer,
} from './support/turnSettingsSession.js';

/** A turn whose own configuration read Codex refused says so before its other warnings. */
const UNREAD_WARNING = ['codex_app_server_configuration_unread',
  'Codex did not finish reading its configuration, so credentials it names may not be replaced.'];

// ------------------------------------------------------------------------------------------------
//                Native Traffic
// ------------------------------------------------------------------------------------------------


/** The provider's own session: the runtime retires a session whose turn failed, so only it shows the next turn. */
function openProviderSession(harness: MaterializedProbedCodexInstance, revision: string, chosen: Readonly<Record<string, string>>) {
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  return harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration(revision, chosen), onBindingCreated() {},
  });
}


// ------------------------------------------------------------------------------------------------
//                Codex Already Holds The Value
// ------------------------------------------------------------------------------------------------

test("choosing the value Codex resolved for the thread, then Codex default, writes nothing back", async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'turn-settings'), 'already-held');
  t.after(() => session.close({ reason: 'other' }));
  await runCatalogTurn(session, 'already-held-1');
  await applySelection(session, 'approval_policy', 'on-request');
  await runCatalogTurn(session, 'already-held-2');
  const restoredFrom = fixture.requests.length;

  await applySelection(session, 'approval_policy', 'codex-default');
  const events = [...await runCatalogTurn(session, 'already-held-3'), ...await runCatalogTurn(session, 'already-held-4')];

  assert.deepEqual(fixture.requests.filter(({ method }) => method === 'turn/start').map(({ params }) => params?.approvalPolicy),
    [undefined, 'on-request', undefined, undefined]);
  assert.deepEqual(fixture.requests.slice(restoredFrom).flatMap(({ method, params }) =>
    params?.approvalPolicy === undefined ? [] : [[method, params.approvalPolicy]]), []);
  assert.deepEqual(warnings(events), []);
});

// ------------------------------------------------------------------------------------------------
//                Turn Start Outcomes
// ------------------------------------------------------------------------------------------------

test('a model Codex refused with its turn/start is never restored', async (t) => {
  const harness = await materializeProbedCodexInstance({
    session: sessionProcesses((count, id) => count === 1
      ? [{ id, error: { code: -32600, message: 'Codex refused the turn.' } }]
      : completedTurn(id, `turn-${count}`)),
  });
  t.after(() => harness.dispose());
  const session = await openProviderSession(harness, 'turn-settings-refused', { model: 'gpt-5.5' });
  t.after(() => session.close({ reason: 'other' }));
  await assert.rejects(runTurn(session, 'turn-settings-refused-1'), /Codex refused the turn/u);

  await applySelection(session, 'model', 'codex-default');
  await runTurn(session, 'turn-settings-refused-2');
  await runTurn(session, 'turn-settings-refused-3');

  assert.deepEqual(sent(harness.sessions, 'turn/start').map(({ model }) => model), ['gpt-5.5', undefined, undefined]);
});

test("a model whose turn/start receipt was lost is restored once, then the thread is Codex's own again", async (t) => {
  const harness = await materializeProbedCodexInstance({
    session: sessionProcesses((count, id) => count === 1 ? 'exit' : completedTurn(id, `turn-${count}`)),
  });
  t.after(() => harness.dispose());
  const session = await openProviderSession(harness, 'turn-settings-lost', { model: 'gpt-5.5' });
  t.after(() => session.close({ reason: 'other' }));
  await assert.rejects(runTurn(session, 'turn-settings-lost-1'), /exit|closed/u);

  await applySelection(session, 'model', 'codex-default');
  await runTurn(session, 'turn-settings-lost-2');
  await runTurn(session, 'turn-settings-lost-3');

  assert.deepEqual(sent(harness.sessions, 'turn/start').map(({ model }) => model), ['gpt-5.5', 'gpt-6.1-sol', undefined]);
});

// ------------------------------------------------------------------------------------------------
//                The Session's Own Configuration
// ------------------------------------------------------------------------------------------------

/** Every value of `param` Codex was sent, by any request, from the `from`th request of the session on. */
const writesOf = (processes: readonly ScriptedCodexProcess[], param: string, from: number) => processes
  .flatMap((codex) => codex.sentMessages.filter((message): message is CodexAppServerRequest => 'method' in message && 'id' in message))
  .slice(from).flatMap(({ params }) => params?.[param] === undefined ? [] : [params[param]]);

const requestCount = (processes: readonly ScriptedCodexProcess[]) =>
  processes.flatMap((codex) => codex.sentMessages.filter((message) => 'method' in message && 'id' in message)).length;

const kept = (setting: string, value: string) => ['codex_default_not_restored',
  `Codex's own ${setting} for this thread is unknown, so the thread keeps ${value} until another value is chosen.`];

test("a thread resumed with nothing sent takes what thread/resume reports as Codex's own: Codex default restores it, never config.toml's, and later resumes keep it", async (t) => {
  // Codex stored the thread at on-request and read-only; config.toml now says never and danger-full-access.
  const { harness, session, thread } = await scriptedSession(t, 'resumed-own', 'resumed', {}, {
    configRead: () => projectConfiguration({ approval_policy: 'never', sandbox_mode: 'danger-full-access' }),
    turnStart: (count, id) => count === 4 ? 'exit' : completedTurn(id, `turn-${count}`),
  });

  await applySelection(session, 'approval_policy', 'never');
  await applySelection(session, 'sandbox_mode', 'workspace-write');
  await runTurn(session, 'turn-settings-resumed-own-2');
  await applySelection(session, 'approval_policy', 'codex-default');
  await applySelection(session, 'sandbox_mode', 'codex-default');
  const events = await runTurn(session, 'turn-settings-resumed-own-3');
  await assert.rejects(runTurn(session, 'turn-settings-resumed-own-4'), /exit|closed/u);
  events.push(...await runTurn(session, 'turn-settings-resumed-own-5'));

  // A sandbox mode travels only on a resume: the choices go out with one, Codex default returns both with the next,
  // and the resume after that sends nothing. No selection restores the thread or stops Codex before a request carries it.
  const resumes = sent(harness.sessions, 'thread/resume').map(({ approvalPolicy, sandbox }) => [approvalPolicy, sandbox]);
  assert.deepEqual(resumes, [[undefined, undefined], ['never', 'workspace-write'], ['on-request', 'read-only'], [undefined, undefined]]);
  assert.deepEqual(sent(harness.sessions, 'thread/settings/update'), []);
  assert.deepEqual(thread, { approvalPolicy: 'on-request', sandbox: 'read-only', model: 'gpt-6.1-sol', effort: null });
  assert.deepEqual(warnings(events), []);
});

test("a thread resumed with a chosen value cannot know Codex's own: Codex default writes nothing, whatever config.toml says, and the turn says so", async (t) => {
  const { harness, session, thread } = await scriptedSession(t, 'resumed-chosen', 'resumed', { approval_policy: 'on-request', sandbox_mode: 'workspace-write' }, {
    configRead: () => projectConfiguration({ approval_policy: 'never', sandbox_mode: 'danger-full-access' }),
  });
  const from = requestCount(harness.sessions);

  await applySelection(session, 'approval_policy', 'codex-default');
  await applySelection(session, 'sandbox_mode', 'codex-default');
  const events = [...await runTurn(session, 'turn-settings-resumed-chosen-2'), ...await runTurn(session, 'turn-settings-resumed-chosen-3')];

  assert.deepEqual([writesOf(harness.sessions, 'approvalPolicy', from), writesOf(harness.sessions, 'sandbox', from)], [[], []]);
  assert.deepEqual(thread, { approvalPolicy: 'on-request', sandbox: 'workspace-write', model: 'gpt-6.1-sol', effort: null });
  assert.deepEqual(warnings(events), [kept('approval policy', 'On request'), kept('sandbox mode', 'Workspace write')]);
});

test("a thread the session started returns to the value Codex bound as it created the thread, however config.toml reads later", async (t) => {
  let answer: ConfigReadAnswer = projectConfiguration({ approval_policy: 'never' });
  const { harness, session, workingDirectory } = await scriptedSession(t, 'started', 'started', { approval_policy: 'on-request' }, { configRead: () => answer });
  const from = requestCount(harness.sessions);

  answer = projectConfiguration({ approval_policy: 'on-request' });
  await applySelection(session, 'approval_policy', 'codex-default');
  const first = await runTurn(session, 'turn-settings-started-2');
  await applySelection(session, 'approval_policy', 'on-request');
  await runTurn(session, 'turn-settings-started-3');
  answer = UNREADABLE;
  await applySelection(session, 'approval_policy', 'codex-default');
  const again = await runTurn(session, 'turn-settings-started-4');

  // Each selection rides on the next turn, the one process it runs in, and each return to Codex default sends the value
  // bound at the start.
  assert.deepEqual(writesOf(harness.sessions, 'approvalPolicy', from), ['never', 'on-request', 'never']);
  assert.equal(harness.sessions.length, 1);
  // Each process reads its configuration as it opens; no turn reads it again.
  assert.deepEqual(sent(harness.sessions, 'config/read'), Array(harness.sessions.length).fill({ includeLayers: false, cwd: workingDirectory }));
  assert.deepEqual([warnings(first), warnings(again).filter(([code]) => code !== UNREAD_WARNING[0])], [[], []]);
});

test("a configuration Codex cannot read as the session starts its thread leaves Codex's own value unknown: no later read or the instance's configuration stands in", async (t) => {
  const { harness, session } = await scriptedSession(t, 'unread', 'started',
    { approval_policy: 'on-request', model: 'gpt-5.5', reasoning_effort: 'high' },
    { configRead: (count) => count === 1 ? UNREADABLE : projectConfiguration({ approval_policy: 'never' }), catalog: CODEX_EFFECTIVE_CONFIGURATION.cases.neverReadOnly.configRead });
  const from = requestCount(harness.sessions);

  for (const key of ['approval_policy', 'model', 'reasoning_effort']) await applySelection(session, key, 'codex-default');
  const events = await runTurn(session, 'turn-settings-unread-2');

  assert.deepEqual(['approvalPolicy', 'model', 'effort'].map((param) => writesOf(harness.sessions, param, from)), [[], [], []]);
  assert.deepEqual(warnings(events), [
    ['approval policy', 'On request'], ['model', 'gpt-5.5'], ['reasoning effort', 'high'],
  ].map(([setting, value]) => kept(setting!, value!)));
});

test("a configuration Codex cannot read as the session starts its thread leaves the effort for a chosen model unknown: the model's listed default does not stand in", async (t) => {
  const { harness, session } = await scriptedSession(t, 'unread-effort', 'started', { model: 'gpt-6.1-sol', reasoning_effort: 'high' },
    { configRead: () => UNREADABLE, catalog: CODEX_EFFECTIVE_CONFIGURATION.cases.neverReadOnly.configRead });
  const from = requestCount(harness.sessions);

  await applySelection(session, 'reasoning_effort', 'codex-default');
  const events = await runTurn(session, 'turn-settings-unread-effort-2');

  // The first turn said the configuration went unread; a selection starts no new process to say it again.
  assert.deepEqual(writesOf(harness.sessions, 'effort', from), []);
  assert.deepEqual(warnings(events), [kept('reasoning effort', 'high')]);
});

test("a restored approval policy is written once: a running Codex thread keeps it, so a later change to Codex's default writes nothing", async (t) => {
  let answer = projectConfiguration({ approval_policy: 'never' });
  const { harness, session } = await scriptedSession(t, 'follow', 'started', { approval_policy: 'on-request' }, { configRead: () => answer });
  const from = requestCount(harness.sessions);

  await applySelection(session, 'approval_policy', 'codex-default');
  const events = await runTurn(session, 'turn-settings-follow-2');
  answer = projectConfiguration({ approval_policy: 'on-request' });
  events.push(...await runTurn(session, 'turn-settings-follow-3'), ...await runTurn(session, 'turn-settings-follow-4'));

  assert.deepEqual(writesOf(harness.sessions, 'approvalPolicy', from), ['never']);
  assert.deepEqual(warnings(events), []);
});

test('a Codex without config/read gets no warning about a refusal, in any turn', async (t) => {
  const { session } = await resumedWithProjectConfiguration(t, 'unoffered', { approval_policy: 'on-request' },
    () => ({ error: { code: -32601, message: 'Method not found' } }));
  await applySelection(session, 'approval_policy', 'codex-default');
  const events = [...await runTurn(session, 'turn-settings-unoffered-2'), ...await runTurn(session, 'turn-settings-unoffered-3')];

  assert.ok(!warnings(events).some(([code]) => code === UNREAD_WARNING[0]), JSON.stringify(warnings(events)));
});
