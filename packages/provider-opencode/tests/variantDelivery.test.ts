// ------------------------------------------------------------------------------------------------
//                variantDelivery.test.ts - A variant warning is told only as the instance's boundary hands it to its caller (EP-20261205-001 D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn,
  runOpenCodeTurn } from './support/harness.js';
import { catalog, modelWrites, NOT_SENT, pair, SOL, TERRA, turns, warnings } from './support/variantScene.js';

const SESSION_PATH = `/api/session/${OPENCODE_TEST_SESSION}`;
const SOL_NONE = 'openai/gpt-6.1-sol does not offer the variant none, so it was not sent.';
const RELOADED = { event: { type: 'config.updated', data: {} } };
/** What a pending public wait does within a moment: handed over, failed, or still held at the boundary. */
const within = (pending: Promise<unknown>) => Promise.race([pending.then(() => 'handed', () => 'failed'), delay(300).then(() => 'held')]);

/** A `fetch` holding OpenCode's configuration read, once `armed` says so, until released. */
function heldConfigurationRead(armed: (method: string, path: string) => boolean) {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const [method, path] = [init?.method ?? 'GET', new URL(String(url)).pathname];
    if (armed(method, path) && method === 'GET' && path === '/api/config') {
      entered.resolve();
      await release.promise;
    }
    return globalThis.fetch(url, init);
  };
  return { fetch, entered: entered.promise, release: () => release.resolve() };
}

/**
 * A turn on Sol with none chosen, read through its start; then a configuration reload's read is held and the turn's next
 * pull, its omission's warning, waits at the boundary for it.
 */
async function heldOmission(t: TestContext) {
  let armed = false;
  const read = heldConfigurationRead(() => armed);
  // The driver's own instance: the runtime retires a session whose turn reader left, the provider's session goes on.
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([{ pauseMs: 1_000 } as never, RELOADED], 'msg_reload_turn0'),
    turns(1, 'after-held')], resolveVariants: true }, { native: true, options: { fetch: read.fetch } });
  t.after(async () => { read.release(); await harness.dispose(); });
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }, { key: 'variant', optionId: 'none' }]));
  const caller = new AbortController();
  const outputs = session.startTurn({ ...openCodeTurn('First', '1'), signal: caller.signal }).outputs[Symbol.asyncIterator]();
  const before: string[] = [];
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event') before.push(next.value.event.type);
    if (before.at(-1) === 'turn.state_changed') break;
  }
  armed = true;
  await read.entered;
  const omission = outputs.next();
  return { harness, session, caller, outputs, read, omission, before, held: await within(omission) };
}

// Spec: "Notice payload and operation ownership", ordinary turn. Peer: injected configuration reload, its read held by the client.
test('a turn whose caller cancels while its omission waits at the boundary for a refresh has told no one: the next turn on the surviving '
  + 'session warns of it once', { timeout: 30_000 }, async (t) => {
  const turn = await heldOmission(t);
  turn.caller.abort();
  const canceled = await turn.omission.then(() => 'handed', (error: Error) => error.name);
  turn.read.release();
  const next = await runOpenCodeTurn(turn.session, openCodeTurn('Next', '2'));
  assert.deepEqual({ before: turn.before, held: turn.held, canceled, writes: modelWrites(turn.harness.requests), warned: warnings(next) },
    { before: ['turn.started', 'turn.state_changed'], held: 'held', canceled: 'AbortError', writes: [pair(SOL, 'default')], warned: [[NOT_SENT, SOL_NONE]] });
});

// Spec: "Notice payload and operation ownership", ordinary turn; README (a withdrawn reader's pending reads). Peer: as above.
for (const action of ['return', 'throw'] as const) {
  test(`a turn reader that ${action === 'return' ? 'returns' : 'throws'}, its caller's signal live, while its omission waits at the boundary `
    + 'for a refresh settles that pending pull as done before the refresh ends and has told no one: the next turn warns of it once',
  { timeout: 30_000 }, async (t) => {
    const turn = await heldOmission(t);
    const failure = new DOMException('The application stopped reading', 'AbortError');
    const own = Promise.resolve(action === 'return' ? turn.outputs.return!() : turn.outputs.throw!(failure)).catch((error: unknown) => error);
    const pull = await Promise.race([turn.omission, delay(1_000).then(() => 'still waiting')]);
    turn.read.release();
    const next = await runOpenCodeTurn(turn.session, openCodeTurn('Next', '2'));
    assert.deepEqual({ held: turn.held, pull, own: await own, live: !turn.caller.signal.aborted, warned: warnings(next) }, { held: 'held',
      pull: { done: true, value: undefined }, own: action === 'return' ? { done: true, value: undefined } : failure, live: true, warned: [[NOT_SENT, SOL_NONE]] });
  });
}

// Spec: "Notice payload and operation ownership", selection. Peer: injected configuration reload OpenCode sends as the model is
// written, its read held by the client; an identity display policy keeps the warning's fitted text.
test('a model switch whose caller cancels while its receipt, carrying the omission\'s warning, waits at the boundary for a refresh has '
  + 'told no one: the switch stands and the next turn warns of it once', { timeout: 30_000 }, async (t) => {
  let wrote = false;
  const answered = Promise.withResolvers<void>();
  const read = heldConfigurationRead((method, path) => {
    if (method === 'POST' && path === `${SESSION_PATH}/model`) wrote = true;
    return wrote;
  });
  // The selection's read after its write waits until the reload's read is held, so its receipt meets the refresh in flight.
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const after = wrote && (init?.method ?? 'GET') === 'GET' && new URL(String(url)).pathname === SESSION_PATH;
    if (after) await read.entered;
    const answer = await read.fetch(url, init);
    if (after) answered.resolve();
    return answer;
  };
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: pair(TERRA, 'none') } };
  const harness = await createOpenCodeHarness({ sessions, events: [[{ gate: 'model', ...RELOADED }], turns(1, 'after-receipt')], resolveVariants: true },
    { native: true, options: { fetch, displayPolicy: (value: string) => value } });
  t.after(async () => { read.release(); await harness.dispose(); });
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  assert.ok(session.configuration.kind === 'selectable');
  const abort = new AbortController();
  const switching = Promise.resolve(session.configuration.applyConfigurationSelection({ signal: abort.signal, selection: { key: 'model',
    expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: SOL } } }));
  await answered.promise;
  await delay(200);
  const held = await within(switching);
  abort.abort();
  const canceled = await switching.then(() => 'handed', (error: Error) => error.name);
  read.release();
  const model = (await catalog(session)).fields.find(({ key }) => key === 'model')?.currentValue;
  const next = await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  assert.deepEqual({ held, canceled, model, writes: modelWrites(harness.requests), warned: warnings(next) },
    { held: 'held', canceled: 'AbortError', model: SOL, writes: [pair(SOL, 'default')], warned: [[NOT_SENT, SOL_NONE]] });
});
