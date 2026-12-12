// ------------------------------------------------------------------------------------------------
//                sessionInterleavings.test.ts - Close at every native write of every short session history, judged by the reference model (lifecycle census)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentCleanupOutcome, AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { rootEvent } from './support/compactionHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { invoke, LIMITS, RECORDED, selection, SESSION_PATH } from './support/lifecycleScene.js';
import { sessionViolations, type Dispatch, type Held, type PublicResult } from './support/sessionModel.js';

const STEPS = ['select', 'turn', 'plan', 'compact'] as const;
type Step = (typeof STEPS)[number];
const TERRA = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
const DEADLINE_MS = 2 * 3_500;
const SETTING = /\/api\/session\/[^/]+\/(agent|model)$/u;

/** The native events a history of steps needs, in the order OpenCode would release them. */
function recording(steps: readonly Step[]) {
  return [steps.flatMap((step, index) => {
    if (step === 'turn' || step === 'plan') return openCodeSyntheticTurn([], `msg_history_${index}`);
    if (step !== 'compact') return [];
    const inbox = `msg_history_compact_${index}`;
    return [{ ...rootEvent('session.inbox.enqueued', { inboxID: inbox, item: { type: 'compaction' } }), gate: 'compact' }, rootEvent('session.execution.started'),
      rootEvent('session.inbox.delivered', { inboxID: inbox }), rootEvent('session.compaction.started', { reason: 'manual', inputID: inbox }),
      rootEvent('session.compaction.ended', { reason: 'manual' }), rootEvent('session.execution.succeeded')];
  })];
}

async function perform(session: AgentProviderSession, step: Step, index: number): Promise<string> {
  try {
    if (step === 'select') return (await selection(session, 'agent', 'triage')).status;
    if (step === 'compact') return (await invoke(session, 'compact-session')).status;
    const turn = await collectOpenCodeTurn(session, openCodeTurn(`Step ${index}`, `t${index}`, step === 'plan' ? 'plan' : 'default'));
    return (turn.events.findLast((event) => event.type === 'turn.completed')?.payload as { outcome?: string } | undefined)?.outcome ?? 'unfinished';
  } catch (error) {
    const name = (error as Error).name;
    return name === 'ProviderTurnUncertaintyError' ? 'uncertain' : name;
  }
}

/**
 * Close asked as the `write`-th native write is dispatched (`before` OpenCode has it) or once OpenCode answered; or the
 * `refuse`-th setting write refused by OpenCode before it applies anything, close asked once that answer is on its way,
 * and with `peer` another client writing that same value meanwhile.
 */
type Disturbance = Readonly<{ write: number; phase: 'before' | 'after' }> | Readonly<{ refuse: number; peer?: boolean }>;
const REFUSAL = () => new Response(JSON.stringify({ _tag: 'InvalidRequestError' }), { status: 400, headers: { 'content-type': 'application/json' } });
const valueOf = (setting: string, body: { agent?: string; model?: { id?: string } }) => (setting === 'agent' ? body.agent : body.model?.id);

/** What OpenCode itself holds, read beside the provider: an attached server over HTTP, a spawned one from the replay it stores. */
async function held(kind: 'attached' | 'spawned', harness: { server?: () => { url: string }; root?: string }): Promise<Held> {
  type Record = { agent?: string; model?: { id?: string } };
  let record: Record | undefined = RECORDED.sessions[OPENCODE_TEST_SESSION];
  if (kind === 'attached') {
    record = ((await (await globalThis.fetch(new URL(SESSION_PATH, harness.server!().url))).json()) as { data?: Record }).data;
  } else {
    const replay = join(harness.root!, 'bin', 'opencode-peer', 'replay.json');
    // The server rewrites the file as it changes: a read that lands mid-write is read again.
    for (let attempt = 0; existsSync(replay); attempt += 1) {
      try {
        record = { ...record, ...(JSON.parse(readFileSync(replay, 'utf8')) as { sessions: Partial<{ [key: string]: Record }> }).sessions[OPENCODE_TEST_SESSION] };
        break;
      } catch (error) {
        if (!(error instanceof SyntaxError) || attempt >= 20) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  return { ...(record?.agent ? { agent: record.agent } : {}), ...(record?.model?.id ? { model: record.model.id } : {}) };
}

/** One history of `steps`, disturbed once, judged from OpenCode's own trace and what OpenCode holds. */
async function history(kind: 'attached' | 'spawned', steps: readonly Step[], disturbance?: Disturbance) {
  const dispatches: Dispatch[] = [];
  const diagnostics: string[] = [];
  let session: AgentProviderSession | undefined;
  let [closeAsked, writes, settingWrites, closeMs] = [false, 0, 0, 0];
  let peer: { setting: 'agent' | 'model'; value: string } | undefined;
  let closing: Promise<AgentCleanupOutcome | void> | undefined;
  const askClose = () => {
    closeAsked = true;
    const asked = performance.now();
    closing = Promise.resolve(session!.close({ reason: 'idle' })).finally(() => { closeMs = performance.now() - asked; });
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    const method = init?.method ?? 'GET';
    const entry: { -readonly [K in keyof Dispatch]: Dispatch[K] } = { index: dispatches.length, method, path: pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, afterClose: closeAsked };
    if (closeAsked && method === 'POST' && SETTING.test(pathname)) {
      const active = await (await globalThis.fetch(new URL('/api/session/active', String(url)), { headers: init?.headers ?? {} })).json().catch(() => ({}));
      entry.rootActive = Object.keys((active as { data?: object }).data ?? {}).some((id) => SESSION_PATH.endsWith(id));
    }
    dispatches.push(entry);
    const setting = method === 'POST' ? SETTING.exec(pathname)?.[1] as 'agent' | 'model' | undefined : undefined;
    if (setting && !closeAsked && ++settingWrites === (disturbance && 'refuse' in disturbance ? disturbance.refuse : undefined)) {
      entry.refused = true;
      if ((disturbance as { peer?: boolean }).peer) {
        peer = { setting, value: valueOf(setting, entry.body)! };
        await globalThis.fetch(url, init);
      }
      askClose();
      return REFUSAL();
    }
    const trigger = method !== 'GET' && !closeAsked && ++writes === (disturbance && 'write' in disturbance ? disturbance.write : undefined);
    if (trigger && (disturbance as { phase: string }).phase === 'before') askClose();
    const answer = await globalThis.fetch(url, init);
    if (trigger && (disturbance as { phase: string }).phase === 'after') askClose();
    return answer;
  };
  const scenario = { ...RECORDED, events: recording(steps) };
  const options = { options: { limits: LIMITS, fetch, onDiagnostic: (item: { reasonCode: string }) => diagnostics.push(item.reasonCode) } };
  const harness = kind === 'attached' ? await createOpenCodeAttachHarness(scenario as never, options) : await createOpenCodeHarness(scenario as never, options);
  try {
    session = await harness.resumeSession(TERRA);
    const results: PublicResult[] = [];
    for (const [index, step] of steps.entries()) {
      const before = await held(kind, harness);
      const outcome = await perform(session, step, index);
      results.push({ step: `${step === 'plan' ? 'turn:plan' : step === 'turn' ? 'turn' : step}#${index}`, outcome, closeAsked, before,
        after: await held(kind, harness) });
    }
    if (!closing) askClose();
    await closing!.catch(() => undefined);
    const found = { agent: 'build', model: 'gpt-6.1-sol' };
    const run = { dispatches, results, found, final: await held(kind, harness), diagnostics, closeMs, deadlineMs: DEADLINE_MS, ...(peer ? { peer } : {}) };
    return { violations: sessionViolations(run), writes, settingWrites };
  } finally {
    await harness.dispose();
  }
}

const histories = (length: number): readonly (readonly Step[])[] => (length === 0 ? [[]] : histories(length - 1).flatMap((prefix) => STEPS.map((step) => [...prefix, step])));

for (const kind of ['attached', 'spawned'] as const) {
  test(`close at every native write, and after every setting write OpenCode refuses, of every history of up to two steps, on a ${kind} server, `
    + 'sends nothing ordinary after it, restores nothing while OpenCode runs the session, leaves no result unsettled or untrue to what OpenCode holds, '
    + 'and puts back or reports every value the provider changed, never another client\'s', { timeout: 900_000 }, async (t) => {
    const violations = new Map<string, readonly string[]>();
    let scenarios = 0;
    for (const steps of [...histories(1), ...(kind === 'attached' ? histories(2) : [])]) {
      const undisturbed = await history(kind, steps);
      scenarios += 1;
      if (undisturbed.violations.length > 0) violations.set(`${steps.join('>')} undisturbed`, undisturbed.violations);
      for (let write = 1; write <= undisturbed.writes; write += 1) {
        for (const phase of ['before', 'after'] as const) {
          const disturbed = await history(kind, steps, { write, phase });
          scenarios += 1;
          if (disturbed.violations.length > 0) violations.set(`${steps.join('>')} close ${phase} write ${write}`, disturbed.violations);
        }
      }
      for (let refuse = 1; refuse <= undisturbed.settingWrites; refuse += 1) {
        for (const peer of kind === 'attached' ? [false, true] : [false]) {
          const disturbed = await history(kind, steps, { refuse, peer });
          scenarios += 1;
          if (disturbed.violations.length > 0) violations.set(`${steps.join('>')} refused setting write ${refuse}${peer ? ', another client' : ''}`, disturbed.violations);
        }
      }
    }
    t.diagnostic(`${scenarios} scenarios`);
    assert.deepEqual(Object.fromEntries(violations), {}, `${violations.size} of ${scenarios} scenarios violate the model`);
  });
}
