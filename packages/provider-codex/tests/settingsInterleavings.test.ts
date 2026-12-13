// ------------------------------------------------------------------------------------------------
//                settingsInterleavings.test.ts - What each request carries, over every sequence of selections, turns, plan turns, restarts and answers, against an independent reference model; a close's races and timing are sessionModel's - Dependencies: nativeSettings, settingsReference
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentSessionConfiguration } from '@agen-ai/agent-protocol';

import { createCodexSessionNativeSettings, type CodexSettingsOutcome } from '../src/node/session/nativeSettings.js';
import { applyToThread, DEFAULT, EFFECTIVE, FOUND, KEYS, PRESETS, reportOf, type Answer, type Key, type Thread } from './support/settingsModel.js';
import { createReferenceModel } from './support/settingsReference.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

type Op =
  | Readonly<{ kind: 'select'; key: Key; value: string }>
  | Readonly<{ kind: 'turn'; mode: 'default' | 'plan'; answer: Answer; close: Answer; during?: readonly [Key, string]; running?: Running }>;
/** While the turn runs after Codex answered its prompt, before its end: a member's selection, or the session's close. */
type Running = readonly ['select', Key, string] | readonly ['close'];

const ANSWERS: readonly Answer[] = ['accepted', 'refused', 'lost-applied', 'lost-dropped'];
const SELECTIONS: readonly (readonly [Key, string])[] = [
  // `on-request` is Codex's own approval policy: Codex default after a choice of it adopts it without a write.
  ['approval_policy', 'never'], ['approval_policy', 'on-request'], ['approval_policy', DEFAULT], ['model', 'gpt-b'], ['model', DEFAULT],
  ['reasoning_effort', 'high'], ['reasoning_effort', DEFAULT], ['sandbox_mode', 'danger-full-access'], ['sandbox_mode', DEFAULT],
];
/** Selections before and after turns, during a turn's request, default and plan turns, each request answered every way. */
const OPS: readonly Op[] = [
  ...SELECTIONS.map(([key, value]): Op => ({ kind: 'select', key, value })),
  ...ANSWERS.map((answer): Op => ({ kind: 'turn', mode: 'default', answer, close: 'accepted' })),
  ...ANSWERS.flatMap((answer) => ([['reasoning_effort', 'high'], ['model', DEFAULT], ['approval_policy', DEFAULT]] as const).map((during): Op => ({ kind: 'turn', mode: 'default', answer, close: 'accepted', during }))),
  ...ANSWERS.flatMap((answer) => ANSWERS.map((close): Op => ({ kind: 'turn', mode: 'plan', answer, close }))),
  ...(['default', 'plan'] as const).flatMap((mode) => ([['reasoning_effort', 'high'], ['model', DEFAULT], ['approval_policy', 'never'], ['sandbox_mode', 'danger-full-access']] as const)
    .map((selected): Op => ({ kind: 'turn', mode, answer: 'accepted', close: 'accepted', running: ['select', ...selected] }))),
  // The close interrupts the running turn and returns the settings; the turn's own end comes after, as its output drains.
  ...(['default', 'plan'] as const).flatMap((mode) => (['accepted', 'lost-applied'] as const)
    .map((answer): Op => ({ kind: 'turn', mode, answer, close: 'refused', running: ['close'] }))),
  // A stop before the turn's request is written: nothing reaches Codex, and the plan's closing update follows the turn's end.
  ...(['default', 'plan'] as const).map((mode): Op => ({ kind: 'turn', mode, answer: 'unsent', close: 'accepted' })),
  // The close begins before the turn's request is written, and its restore settles that request unsent.
  ...(['default', 'plan'] as const).map((mode): Op => ({ kind: 'turn', mode, answer: 'unsent', close: 'refused', running: ['close'] })),
];
const SETTING_PARAMS = ['approvalPolicy', 'model', 'effort', 'sandbox', 'permissions'] as const;
const outcomeOf = (answer: Answer): CodexSettingsOutcome => answer === 'accepted' || answer === 'refused' || answer === 'unsent' ? answer : 'lost';
const applies = (answer: Answer) => answer === 'accepted' || answer === 'lost-applied';
const describe = (op: Op) => op.kind === 'select' ? `select ${op.key}=${op.value}`
  : `${op.mode} turn ${op.answer}${op.during ? ` (select ${op.during.join('=')} during)` : ''}${op.running ? ` (${op.running.join(' ')} while it runs)` : ''}, close ${op.close}`;

/** The settings parameters of a request, collaboration mode by its name. */
function seen(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const picked: Record<string, unknown> = Object.fromEntries(SETTING_PARAMS.flatMap((name) => params[name] === undefined ? [] : [[name, params[name]]]));
  const mode = (params.collaborationMode as { mode?: string } | undefined)?.mode;
  return mode === undefined ? picked : { ...picked, collaborationMode: mode };
}

/** One session through `ops`, opened by `opening` and closed with `closing`; the first mismatch with the model, if any. */
async function run(opening: 'started' | 'resumed', ops: readonly Op[], closing: Answer): Promise<string | undefined> {
  const settings = createCodexSessionNativeSettings(() => EFFECTIVE);
  const model = createReferenceModel(opening);
  const thread: Thread = { ...FOUND };
  const steps: string[] = [`${opening}`];
  const problem = (message: string) => `${steps.join(' → ')}: ${message}`;
  /** Each setting as the session shows it, which is what a member's next selection is made against. */
  const shown = () => Object.fromEntries(KEYS.map((key) => {
    const configured = settings.configuration();
    const entry = configured.kind === 'selected' ? configured.selections.find((each) => each.key === key) : undefined;
    return [key, entry?.value.fieldKind === 'single_select' ? entry.value.optionId : DEFAULT];
  })) as Record<Key, string>;
  const configuration = (key?: Key, value?: string): AgentSessionConfiguration =>
    codexTestConfiguration('interleaving', key === undefined ? shown() : { ...shown(), [key]: value! });
  settings.configure(codexTestConfiguration('interleaving', Object.fromEntries(KEYS.map((key) => [key, DEFAULT]))));
  const select = (key: Key, value: string) => {
    settings.select(configuration(key, value));
    model.select(key, value);
  };
  const compare = (where: string, actual: Readonly<Record<string, unknown>>, expected: Readonly<Record<string, unknown>>) =>
    isDeepEqual(seen(actual), expected) ? undefined : problem(`${where} sent ${JSON.stringify(seen(actual))}, the model ${JSON.stringify(expected)}`);
  const open = async (kind: 'started' | 'resumed') => {
    await settings.prepare(async () => ({ config: { approval_policy: FOUND.approval, model: FOUND.model, model_reasoning_effort: FOUND.effort } }), undefined);
    const opening = await settings.opening();
    opening.sending();
    const params = opening.params;
    const expected = model.request('opening');
    const mismatch = compare(`the ${kind} opening`, params, expected.params);
    if (mismatch) return mismatch;
    applyToThread(thread, params);
    const report = reportOf(thread);
    settings.observeOpening(kind, report);
    settings.collaboration.observeOpening('thread-model', report);
    settings.settleOpening('accepted');
    expected.answer('accepted');
    model.reported(thread, new Set(KEYS.filter((key) => key === 'approval_policy' ? params.approvalPolicy !== undefined : key === 'sandbox_mode' && params.sandbox !== undefined)));
    return undefined;
  };
  /** A request the model predicted, answered `answer`: Codex applies it, or not, and both sides record the answer. */
  const settle = (proposal: { readonly params: Record<string, unknown>; readonly settle: (outcome: CodexSettingsOutcome) => void }, expected: { answer: (answer: Answer) => void }, answer: Answer) => {
    if (applies(answer)) applyToThread(thread, proposal.params);
    proposal.settle(outcomeOf(answer));
    expected.answer(answer);
  };

  const opened = await open(opening);
  if (opened) return opened;
  for (const op of ops) {
    steps.push(describe(op));
    if (op.kind === 'select') { select(op.key, op.value); continue; }
    if (settings.needsOpening() !== model.needsOpening()) return problem(`needsOpening ${settings.needsOpening()}, the model ${model.needsOpening()}`);
    if (settings.needsOpening()) {
      const reopened = await open('resumed');
      if (reopened) return reopened;
    }
    const prepared = await settings.collaboration.prepare(op.mode, async () => PRESETS, undefined);
    const proposal = await settings.turn(prepared);
    if (op.answer !== 'unsent') proposal.sending();
    const expected = model.request('turn', op.mode);
    const mismatch = compare('the turn', proposal.params, expected.params);
    if (mismatch) return mismatch;
    if (op.during) select(...op.during);
    if (op.answer === 'unsent' && op.running?.[0] === 'close') return closeSession(true, () => expected.answer('unsent'));
    settle(proposal, expected, op.answer);
    const ran = op.answer === 'accepted' ? expected.ran(thread) : undefined;
    if (ran) return problem(ran);
    if (op.running?.[0] === 'select') select(op.running[1], op.running[2]);
    if (op.running?.[0] === 'close') return closeSession(true);
    const ended = await endTurn(op.close);
    if (ended) return ended;
  }
  return closeSession(false);

  /** Every turn's end asks for the plan's closing update, as the turn's execution does. */
  async function endTurn(answer: Answer): Promise<string | undefined> {
    const back = await settings.planReturn();
    const expectedBack = model.request('update', 'return');
    const backMismatch = compare('the plan return', back.params, expectedBack.params);
    if (backMismatch) return backMismatch;
    const backPick = model.carriesPick(seen(back.params));
    if (backPick) return problem(`the plan return carries the pending ${backPick} pick`);
    settle(back, expectedBack, Object.keys(back.params).length === 0 ? 'accepted' : answer);
    if (settings.collaboration.keepsPlan() !== model.keepsPlan()) return problem(`keepsPlan ${settings.collaboration.keepsPlan()}, the model ${model.keepsPlan()}`);
    if (thread.mode === 'plan' && !settings.collaboration.keepsPlan()) return problem('Codex holds plan mode and the session says it does not');
    return undefined;
  }

  /**
   * The close's restore; with a turn still running, its end follows and finds the client sealed, so nothing it sends
   * is written. `unsentTurn`: the model's side of the close settling a turn's request that never went.
   */
  async function closeSession(turnRunning: boolean, unsentTurn?: () => void): Promise<string | undefined> {
    steps.push(`close ${closing}`);
    const restoration = await settings.restoration();
    unsentTurn?.();
    const mismatch = compare('the close', restoration.params, model.restoration());
    if (mismatch) return mismatch;
    const closePick = model.carriesPick(seen(restoration.params));
    if (closePick) return problem(`the close carries the pending ${closePick} pick`);
    if (applies(closing)) applyToThread(thread, restoration.params);
    restoration.settle(outcomeOf(closing));
    model.closeAnswered(restoration.params, closing);
    if (closing === 'accepted' && restoration.unrestorable.length === 0) {
      // A plan whose start went unanswered may or may not be on the thread; the session says so rather than guess.
      const fields = model.keepsPlan() ? ['approval', 'model', 'effort', 'profile'] as const : ['approval', 'model', 'effort', 'profile', 'mode'] as const;
      const left = fields.filter((field) => thread[field] !== FOUND[field]);
      if (left.length) return problem(`the accepted close left ${left.join(', ')} moved from the found values`);
    }
    if (turnRunning) {
      const ended = await endTurn('unsent');
      if (ended) return ended;
    }
    const final = shown();
    for (const key of KEYS) {
      if (final[key] !== model.current(key)) return problem(`the session shows ${key}=${final[key]}, the model ${model.current(key)}`);
    }
    const unapplied = [...settings.unapplied()].map((key) => key === 'permission_profile' ? 'sandbox_mode' : key).sort();
    if (!isDeepEqual(unapplied, [...model.unapplied()].sort())) return problem(`the close reports ${unapplied.join(', ') || 'nothing'} not applied, the model ${model.unapplied().join(', ') || 'nothing'}`);
    return undefined;
  }
}

const isDeepEqual = (left: unknown, right: unknown) => {
  try { assert.deepStrictEqual(left, right); return true; } catch { return false; }
};

/** Every sequence of `depth` operations from `OPS`. */
function* sequences(depth: number, prefix: readonly Op[] = []): Generator<readonly Op[]> {
  if (prefix.length === depth) { yield prefix; return; }
  for (const op of OPS) {
    const closes = op.kind === 'turn' && op.running?.[0] === 'close';
    if (closes && prefix.length < depth - 1) continue;
    yield* sequences(depth, [...prefix, op]);
  }
}

for (const opening of ['started', 'resumed'] as const) {
  test(`every interleaving of three operations on a ${opening} thread matches the reference model, each close accepted or lost`, { timeout: 600_000 }, async () => {
    const problems: string[] = [];
    let runs = 0;
    const depth = Number(process.env.MS007_INTERLEAVING_DEPTH ?? 3);
    for (const ops of sequences(depth)) {
      for (const closing of ['accepted', 'lost-dropped'] as const) {
        runs++;
        const found = await run(opening, ops, closing);
        if (found) problems.push(found);
        if (problems.length >= 5) break;
      }
      if (problems.length >= 5) break;
    }
    assert.deepEqual(problems, [], `${problems.length} of ${runs} runs differ from the model`);
    // Every sequence ran, each close both ways: a close while a turn runs ends the session, so it comes only last.
    const closes = OPS.filter((op) => op.kind === 'turn' && op.running?.[0] === 'close').length;
    assert.equal(runs, 2 * (OPS.length - closes) ** (depth - 1) * OPS.length);
  });
}

const turn: Op = { kind: 'turn', mode: 'default', answer: 'accepted', close: 'accepted' };
const pick = (key: Key, value: string): Op => ({ kind: 'select', key, value });
/** The item 7 effort cases, longer than the enumeration reaches: gpt-b does not list the thread's own effort, `max`. */
const SCENARIOS: readonly (readonly [string, readonly Op[]])[] = [
  ["a restored model default returns to the thread's own effort when the model returns (A 31)",
    [pick('model', 'gpt-b'), pick('reasoning_effort', 'low'), turn, pick('reasoning_effort', DEFAULT), turn, pick('model', DEFAULT), turn]],
  ["the thread's own effort stays through a model that does not list it (A 30)",
    [pick('reasoning_effort', 'low'), turn, pick('reasoning_effort', DEFAULT), turn, pick('model', 'gpt-b'), turn]],
  ['a restore whose answer is lost is sent again, and a refused one changes nothing',
    [pick('approval_policy', 'never'), turn, pick('approval_policy', DEFAULT), { ...turn, answer: 'lost-dropped' }, turn, pick('model', 'gpt-b'), { ...turn, answer: 'refused' }, turn]],
  ['a plan Codex acknowledged is still returned when a later plan turn\'s answer is lost',
    [{ ...turn, mode: 'plan', close: 'refused' }, { ...turn, mode: 'plan', answer: 'lost-dropped' }, turn]],
];

test('the item 7 effort and answer scenarios beyond three operations match the reference model', async () => {
  const problems: string[] = [];
  for (const [name, ops] of SCENARIOS) {
    for (const opening of ['started', 'resumed'] as const) {
      const found = await run(opening, ops, 'accepted');
      if (found) problems.push(`${name}: ${found}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the next turn waits for the plan's closing update, and decides the mode from its answer", async () => {
  for (const answer of ANSWERS) {
    const settings = createCodexSessionNativeSettings(() => EFFECTIVE);
    settings.configure(codexTestConfiguration('plan-window', Object.fromEntries(KEYS.map((key) => [key, DEFAULT]))));
    await settings.prepare(async () => ({ config: {} }), undefined);
    await settings.opening();
    settings.observeOpening('started', reportOf(FOUND));
    settings.collaboration.observeOpening('thread-model', reportOf(FOUND));
    settings.settleOpening('accepted');
    const plan = await settings.turn(await settings.collaboration.prepare('plan', async () => PRESETS, undefined));
    plan.settle('accepted');
    const back = await settings.planReturn();
    let decided = false;
    const next = settings.turn(await settings.collaboration.prepare('default', async () => PRESETS, undefined)).then((proposal) => { decided = true; return proposal; });
    await new Promise<void>(setImmediate);
    assert.equal(decided, false, `the next turn decided before the closing update had an answer (${answer})`);
    back.settle(outcomeOf(answer));
    // A lost update may or may not have ended the plan: the turn sends the found mode, as it does for a refused one.
    const mode = ((await next).params.collaborationMode as { mode?: string } | undefined)?.mode;
    assert.equal(mode, answer === 'accepted' ? undefined : 'default', answer);
  }
});

for (const answer of ['accepted', 'refused', 'none by the deadline'] as const) {
  test(`a close waits for a sent write's answer within its deadline and restores from it (${answer})`, async () => {
    const settings = createCodexSessionNativeSettings(() => EFFECTIVE);
    const defaults = Object.fromEntries(KEYS.map((key) => [key, DEFAULT]));
    settings.configure(codexTestConfiguration('close-unanswered', defaults));
    await settings.prepare(async () => ({ config: {} }), undefined);
    (await settings.opening()).sending();
    settings.observeOpening('started', reportOf(FOUND));
    settings.collaboration.observeOpening('thread-model', reportOf(FOUND));
    settings.settleOpening('accepted');
    settings.select(codexTestConfiguration('close-unanswered', { ...defaults, approval_policy: 'never' }));
    const turn = await settings.turn(await settings.collaboration.prepare('default', async () => PRESETS, undefined));
    assert.equal(turn.params.approvalPolicy, 'never');
    turn.sending();
    const deadline = new AbortController();
    const restoring = settings.restoration(deadline.signal).then((restoration) => seen(restoration.params), (error: Error) => error.message);
    if (answer === 'none by the deadline') deadline.abort(new Error('deadline'));
    else turn.settle(answer);

    assert.deepEqual(await restoring, answer === 'accepted' ? { approvalPolicy: FOUND.approval } : answer === 'refused' ? {} : 'deadline');
    // At the deadline the write may or may not be on the thread: the session counts it as possibly there.
    if (answer === 'none by the deadline') assert.equal(settings.moved(), true);
  });
}

test('a close counts a turn\'s request that never went to Codex as unsent: nothing returns, and the selection still waits', async () => {
  const settings = createCodexSessionNativeSettings(() => EFFECTIVE);
  const defaults = Object.fromEntries(KEYS.map((key) => [key, DEFAULT]));
  settings.configure(codexTestConfiguration('close-unsent', defaults));
  await settings.prepare(async () => ({ config: {} }), undefined);
  await settings.opening();
  settings.observeOpening('started', reportOf(FOUND));
  settings.collaboration.observeOpening('thread-model', reportOf(FOUND));
  settings.settleOpening('accepted');
  settings.select(codexTestConfiguration('close-unsent', { ...defaults, approval_policy: 'never' }));
  const turn = await settings.turn(await settings.collaboration.prepare('default', async () => PRESETS, undefined));
  assert.equal(settings.restoreDue(), false);
  const restoration = await Promise.race([settings.restoration(), new Promise<undefined>((resolve) => setTimeout(resolve, 1_000))]);

  assert.deepEqual(restoration && seen(restoration.params), {});
  turn.settle('refused');
  const configured = settings.configuration();
  const approval = configured.kind === 'selected' ? configured.selections.find(({ key }) => key === 'approval_policy')?.value : undefined;
  assert.deepEqual(approval, { fieldKind: 'single_select', optionId: 'never' });
});
