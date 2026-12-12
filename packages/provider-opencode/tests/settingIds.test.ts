// ------------------------------------------------------------------------------------------------
//                settingIds.test.ts - OpenCode's agent and model ids read by its own rule, and a setting it reports unreadable (review 22, general P1)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings } from '../src/node/sessionSettings.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

type Session = Awaited<ReturnType<Awaited<ReturnType<typeof createOpenCodeHarness>>['createSession']>>;
type Result = Readonly<{ status: string; error?: Readonly<{ code: string; message: string }> }>;
type Catalog = Readonly<{ fields: readonly Readonly<{ key: string; options: readonly Readonly<{ optionId: string }>[] }>[] }>;
const configuration = (session: Session) => (session as unknown as { configuration: {
  applyConfigurationSelection(input: unknown): Promise<Result>; listConfiguration(): Catalog | Promise<Catalog> } }).configuration;
const select = (session: Session, key: string, optionId: string) => configuration(session).applyConfigurationSelection({ selection: {
  key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } });
const writes = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? entry.body?.model?.id ?? null]);

const AGENT = 'révision';
const custom = { id: AGENT, name: 'Révision', mode: 'primary' };

test('review 22: a listed agent whose id is not printable ASCII is offered, and selecting it completes', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_r22_a')], extraAgents: [custom] });
  try {
    const session = await harness.createSession();
    const field = (await configuration(session).listConfiguration()).fields.find((entry) => entry.key === 'agent');
    assert.ok(field?.options.some((option) => option.optionId === AGENT), 'offered');
    assert.deepEqual(await select(session, 'agent', AGENT), { status: 'completed' });
  } finally {
    await harness.dispose();
  }
});

test('review 22: a session opened with that agent selected runs its turns', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_r22_c'), openCodeSyntheticTurn([], 'msg_r22_d')], extraAgents: [custom] });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: AGENT }]));
    const first = await runOpenCodeTurn(session, openCodeTurn('Work', '1'));
    const second = await runOpenCodeTurn(session, openCodeTurn('Work again', '2'));
    const prompts = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/prompt$/u.test(String(entry.path))).length;
    assert.deepEqual([first.at(-1)?.type, second.at(-1)?.type, prompts, writes(harness.requests())], ['turn.completed', 'turn.completed', 2, [['agent', AGENT]]]);
  } finally {
    await harness.dispose();
  }
});

test('review 22: a session that holds that agent goes back to it after a plan turn, never to OpenCode\'s default build', { timeout: 30_000 }, async () => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: AGENT, model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } } };
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_r22_b')], extraAgents: [custom] });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration());
    assert.equal((await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'))).at(-1)?.type, 'turn.completed');
    assert.deepEqual(writes(harness.requests()), [['agent', 'plan'], ['agent', AGENT]]);
  } finally {
    await harness.dispose();
  }
});

/** A session whose agent and model OpenCode reports in a form that is no id until the provider writes one. */
function unreadable() {
  const state: { agent?: unknown; model?: unknown } = { agent: { id: 'review' }, model: { providerID: 'openai' } };
  const written: [string, string][] = [];
  const client = { request: async (request: { method: string; path: string; body?: unknown }) => {
    if (request.method === 'GET') return { data: { id: 'ses_unreadable', agent: state.agent, model: state.model } } as never;
    const body = request.body as { agent?: string; model?: { id: string } };
    if (request.path.endsWith('/agent')) written.push(['agent', (state.agent = body.agent!) as string]);
    else written.push(['model', (state.model = body.model!).id]);
    return undefined as never;
  } };
  return { written, client };
}
const EFFECTIVE = { agents: [{ id: 'plan', label: 'Plan' }], models: [], defaultAgent: 'build',
  defaultModel: { ref: 'openai/sol', providerID: 'openai', id: 'sol', label: 'Sol' } } as never;

test('a value OpenCode reports unreadable never becomes a write of its default: a plan turn over it is refused before it writes, a variant '
  + 'needs the model it cannot read, a choice over it is written, going back to OpenCode default is not applied (it needs the value '
  + 'it cannot read), and close leaves the choice and reports it', async () => {
  const { written, client } = unreadable();
  const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_unreadable', selections: new Map() });
  await assert.rejects(settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, interactionMode: 'plan' }), { reasonCode: 'opencode_plan_agent_unrestorable' });
  assert.deepEqual(await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['variant', 'high']]) }), ['model']);
  assert.deepEqual(written, []);
  assert.deepEqual(await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'custom']]) }), []);
  await assert.rejects(settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'opencode-default'], ['model', 'openai/terra']]) }),
    { reasonCode: 'opencode_setting_unreadable' });
  assert.deepEqual(written, [['agent', 'custom']], 'a selection not applied whole writes nothing');
  assert.deepEqual(await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, interactionMode: 'default' }), []);
  const reported: string[] = [];
  await settings.close({ owner: openCodeBackgroundWrites, client: async () => client, effective: () => EFFECTIVE, report: (code) => reported.push(code) });
  assert.deepEqual([written, reported], [[['agent', 'custom']], ['opencode_setting_unreadable']]);
});

test('a put-back OpenCode refuses at close leaves the session as it is and is reported as a diagnostic', { timeout: 30_000 }, async () => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build' } };
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_refused_put_back')], rejectedAgents: ['build'],
    extraAgents: [{ id: 'triage', name: 'Triage', mode: 'primary' }] }, { options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic.reasonCode); } } });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
    assert.equal((await runOpenCodeTurn(session, openCodeTurn('Work', '1'))).at(-1)?.type, 'turn.completed');
    await session.close({ reason: 'idle' });
    assert.deepEqual(writes(harness.requests()), [['agent', 'triage'], ['agent', 'build']]);
    assert.ok(diagnostics.includes('opencode_settings_not_restored'), JSON.stringify(diagnostics));
  } finally {
    await harness.dispose();
  }
});

test('close of a session that held an agent OpenCode reports unreadable leaves it as the member\'s choice left it and reports it as a '
  + 'diagnostic, never writing OpenCode\'s default', { timeout: 30_000 }, async () => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: { id: 'review' } } };
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_unreadable')],
    extraAgents: [{ id: 'triage', name: 'Triage', mode: 'primary' }] },
    { options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic.reasonCode); } } });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
    assert.equal((await runOpenCodeTurn(session, openCodeTurn('Work', '1'))).at(-1)?.type, 'turn.completed');
    await session.close({ reason: 'idle' });
    assert.deepEqual(writes(harness.requests()), [['agent', 'triage']]);
    assert.ok(diagnostics.includes('opencode_setting_unreadable'), JSON.stringify(diagnostics));
  } finally {
    await harness.dispose();
  }
});

test('review 23: selecting OpenCode default over an agent OpenCode reported unreadable before is reported as not applied, and the '
  + 'session keeps the member\'s choice', { timeout: 30_000 }, async () => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: { id: 'review' } } };
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_r23_default')],
    extraAgents: [{ id: 'triage', name: 'Triage', mode: 'primary' }] });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
    assert.equal((await runOpenCodeTurn(session, openCodeTurn('Work', '1'))).at(-1)?.type, 'turn.completed');
    const result = await select(session, 'agent', 'opencode-default');
    assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_setting_unreadable']);
    assert.deepEqual(writes(harness.requests()), [['agent', 'triage']]);
  } finally {
    await harness.dispose();
  }
});
