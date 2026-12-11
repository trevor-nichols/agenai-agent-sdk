// ------------------------------------------------------------------------------------------------
//                sentCalls.test.ts - Every request the provider sends Claude Code goes through one primitive (checklist 7)
// ------------------------------------------------------------------------------------------------
// The census is the typecheck: the connection's query offers its reads alone, and a control method is reachable only through the
// session's sender (src/node/session/sent.ts). Each public call that sends answers its caller's abort at once with what a call still
// in flight gets, the request goes on, owned, and its outcome is reported once when it settles (`claude_code_abandoned_call_settled`,
// naming the operation). An application callback's rejected promise never reaches the provider or the process.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import type { ClaudeCodeNativeConnection } from '../src/node/session/native.js';
import { launched } from './support/planPeer.js';
import { controlsIn, drain, INITIALIZE, openRealPeer, settlesWithin, until, userFramesIn } from './support/realPeer.js';

/** Whether the connection's query offers a member named `Name`. */
type Offered<Name extends string> = Name extends keyof ClaudeCodeNativeConnection['query'] ? true : false;

/** The typecheck proves the query offers no control method, and still offers its reads. */
export const census: { readonly [Name in 'setPermissionMode' | 'setModel' | 'applyFlagSettings' | 'interrupt' | 'stopTask'
  | 'cancelAsyncMessage' | 'initializationResult']: Offered<Name> } = {
  // A mode write goes through the sender, a model write, an effort write, an interrupt, a subagent's stop, and a withdrawal of queued input.
  setPermissionMode: false, setModel: false, applyFlagSettings: false, interrupt: false, stopTask: false, cancelAsyncMessage: false,
  initializationResult: true,
};

const model = { value: 'claude-sonnet-test', displayName: 'Sonnet (test)', description: 'A model the scripted Claude offers.' };
const withModels = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };
type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof openRealPeer>>['session']>>;

async function selection(opened: Opened, key: string, pick: (optionId: string) => boolean, signal: AbortSignal) {
  if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const catalog = await opened.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === key)!;
  const option = field.fieldKind === 'single_select' ? field.options.find((entry) => pick(entry.optionId)) : undefined;
  if (!option) return assert.fail(`an option for ${key}`);
  return opened.configuration.applyConfigurationSelection({ selection: { key, expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: option.optionId } }, signal } as never);
}

const settledLate = (diagnostics: readonly ClaudeCodeDiagnostic[]) => diagnostics
  .filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled').map((entry) => entry.operation);

for (const [name, key, pick, control, initialize] of [
  ['a model selection', 'model', (id: string) => id !== 'claude-default', 'set_model', withModels],
  ['a permission-mode selection', 'permission_mode', (id: string) => id === 'acceptEdits', 'set_permission_mode', launched('default')],
] as const) {
  test(`${name} whose caller aborts while Claude withholds its answer is accepted at once, and its outcome is reported once it settles`, {
    timeout: 30_000 }, async (t) => {
    const diagnostics: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [initialize] }, steps: [{ awaitControl: control }, { pause: 1_500 }, { respond: control }] },
      { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 500 } }, true);
    const opened = await peer.session();
    const caller = new AbortController();
    const applying = selection(opened, key, pick, caller.signal);
    await until(async () => (await peer.traffic()).some((entry) => entry.in?.includes(`"${control}"`)));
    let answered: { status: string } | undefined;
    void Promise.resolve(applying).then((result) => { answered = result as typeof answered; });
    caller.abort();
    await until(() => answered !== undefined, 300);
    assert.equal(answered!.status, 'accepted');
    assert.deepEqual(settledLate(diagnostics), [], 'Claude has not answered yet');
    await until(() => settledLate(diagnostics).length > 0, 10_000);
    assert.equal(settledLate(diagnostics).length, 1);
    await opened.close({ reason: 'shutdown' });
  });
}

test('a request Claude never answers settles at Claude Code\'s observed exit, reported once as unanswered', { timeout: 30_000 }, async (t) => {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [withModels] }, steps: [{ awaitControl: 'set_model' }, { pause: 20_000 },
    { respond: 'set_model' }] }, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 300 } }, true);
  const opened = await peer.session();
  const caller = new AbortController();
  const applying = selection(opened, 'model', (id) => id !== 'claude-default', caller.signal);
  await until(async () => (await peer.traffic()).some((entry) => entry.in?.includes('"set_model"')));
  caller.abort();
  assert.equal((await applying).status, 'accepted');
  await opened.close({ reason: 'shutdown' });
  await until(() => settledLate(diagnostics).length > 0, 15_000);
  assert.deepEqual(diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled').map((entry) => [entry.operation, entry.outcome]),
    [['model', 'unanswered']]);
});

test('an interrupt whose caller aborts is reported once after joined close leaves it unanswered', { timeout: 30_000 }, async (t) => {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { pause: 10_000 }, { respond: 'interrupt' }], termGrace: 1_500 },
  { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 500 } }, true);
  const opened = await peer.session();
  const turnId = parseAgentTurnId('turn-interrupted');
  const turn = drain(opened.startTurn({ turnId, interactionMode: 'default',
    parts: [{ type: 'text', text: 'Work.' }] }).outputs[Symbol.asyncIterator]()).catch(() => undefined);
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  assert.equal(opened.interruption.kind, 'supported');
  const caller = new AbortController();
  const interrupting = opened.interruption.interruptTurn({ turnId, reason: 'user_requested', signal: caller.signal });
  await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1);
  caller.abort();
  assert.equal((await settlesWithin(300, interrupting)).outcome, 'resolved');
  assert.equal((await interrupting).status, 'accepted');
  assert.deepEqual(await opened.close({ reason: 'shutdown' }), { cleanup: 'owed' });
  assert.deepEqual(settledLate(diagnostics).filter((operation) => operation === 'interrupt'), []);
  await until(() => settledLate(diagnostics).includes('interrupt'));
  await peer.instance.dispose();
  await turn;
  const traffic = await peer.traffic();
  assert.equal(controlsIn(traffic, 'interrupt').length, 1);
  assert.equal(traffic.some((entry) => entry.out === 'response:interrupt:0'), false);
  assert.deepEqual(diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled'
    && entry.operation === 'interrupt').map(({ outcome }) => outcome), ['unanswered']);
});

test('an application callback\'s rejected promise reaches neither the provider nor the process', { timeout: 30_000 }, async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitUser: 'prompt-1' }, { pause: 5_000 }] },
    { onDiagnostic: () => Promise.reject(new Error('the application\'s diagnostic observer failed')) }, true);
  const opened = await peer.session();
  void (async () => { try { for await (const output of opened.startTurn({ turnId: parseAgentTurnId('turn-observed'), interactionMode: 'default',
    parts: [{ type: 'text', text: 'Work.' }], onProviderExecutionStarted: () => Promise.reject(new Error('the application\'s observer failed')) } as never)
    .outputs) void output; } catch { /* Ended by close. */ } })();
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  await opened.close({ reason: 'shutdown' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(unhandled, []);
});
