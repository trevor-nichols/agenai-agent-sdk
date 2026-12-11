// ------------------------------------------------------------------------------------------------
//                requestAttribution.test.ts - No request is refused because the provider cannot place its session
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_ATTRIBUTION_WAIT_MS } from '../src/node/requestAttribution.js';
import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { answerRequest } from './support/drives.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';

const root = OPENCODE_TEST_SESSION;
/** Lookups OpenCode never answers within a test. */
const NEVER = 1_000;
/** A request that never reaches the application leaves its turn waiting; the session closes after this. */
const DEADLINE_MS = 10_000;

const child = (id: string) => ({ id, parentID: root });
const silent = (ids: readonly string[]): Partial<OpenCodeScriptedScenario> => ({
  sessions: Object.fromEntries(ids.map((id) => [id, child(id)])), unlisted: ids,
  sessionLookupFailures: Object.fromEntries(ids.map((id) => [id, NEVER])),
});
const asked = (id: string, sessionID: string, extra: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent[] => [
  { event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources: ['ls'], save: [], ...extra } } },
  { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID } } },
];
const questioned = (id: string, sessionID: string): OpenCodeRecordedEvent[] => [
  { event: { type: 'form.created', data: { form: { id, sessionID, title: 'Questions', metadata: { kind: 'question' },
    fields: [{ key: 'q0', title: 'Color preference', type: 'string', options: [{ value: 'Red', label: 'Red' }], custom: true }] } } } },
  { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } },
];
const step = (sessionID: string, index: number, padding?: string): OpenCodeRecordedEvent =>
  ({ event: { type: 'session.step.started', data: { sessionID, index, ...(padding ? { padding } : {}) } } });

interface Row {
  readonly path: string;
  readonly mode: 'spawn' | 'attach';
  readonly scenario: OpenCodeScriptedScenario;
  /** Every request, as OpenCode's request id and the session that asked. */
  readonly asks: readonly (readonly [id: string, sessionID: string, kind: 'permission' | 'question'])[];
  /** Another client's request on an attached server: it reaches no one here and gets no reply. */
  readonly left?: boolean;
  readonly turns?: number;
  /** A session OpenCode does not hold, sent last between turns: its lookup proves the provider read what came before. */
  readonly readMarker?: string;
}

const LIMITED = Array.from({ length: 257 }, (_, index) => `ses_limit_${String(index).padStart(3, '0')}`);
const CROWD = Array.from({ length: 65 }, (_, index) => `ses_crowd_${String(index).padStart(2, '0')}`);

const ROWS: readonly Row[] = [
  { path: 'a subagent in the tree (its own session and request ids)', mode: 'spawn', asks: [['per_tree', 'ses_attr_child', 'permission']],
    scenario: { events: [openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: 'ses_attr_child', parentID: root, title: 'Child' } } },
      ...asked('per_tree', 'ses_attr_child')])] } },
  { path: 'a session OpenCode places under another root, asked before and after it is placed', mode: 'spawn',
    asks: [['per_root_other', 'ses_attr_other', 'permission'], ['frm_root_other', 'ses_attr_other', 'question']],
    scenario: { sessions: { ses_attr_other: { id: 'ses_attr_other' } },
      events: [openCodeSyntheticTurn([...asked('per_root_other', 'ses_attr_other'), ...questioned('frm_root_other', 'ses_attr_other')])] } },
  { path: 'a subagent past the followed-session limit', mode: 'spawn', asks: [['per_beyond', LIMITED.at(-1)!, 'permission']],
    scenario: { sessions: Object.fromEntries(LIMITED.map((id) => [id, child(id)])), events: [openCodeSyntheticTurn(asked('per_beyond', LIMITED.at(-1)!))] } },
  { path: 'a subagent past the followed-session limit, on an attached server', mode: 'attach', asks: [['per_beyond_attached', LIMITED.at(-1)!, 'permission']],
    scenario: { sessions: Object.fromEntries(LIMITED.map((id) => [id, child(id)])), events: [openCodeSyntheticTurn(asked('per_beyond_attached', LIMITED.at(-1)!))] } },
  { path: 'a session whose ancestry OpenCode never answers', mode: 'spawn', asks: [['per_silent', 'ses_attr_silent', 'permission']],
    scenario: { ...silent(['ses_attr_silent']), events: [openCodeSyntheticTurn(asked('per_silent', 'ses_attr_silent'))] } },
  { path: 'a session past the limit of sessions of unknown ancestry', mode: 'spawn', asks: [['per_crowded', CROWD.at(-1)!, 'permission']],
    scenario: { ...silent(CROWD), events: [openCodeSyntheticTurn([...CROWD.slice(0, -1).map((id) => step(id, 0)), ...asked('per_crowded', CROWD.at(-1)!)])] } },
  { path: 'a session of unknown ancestry whose held events fill the byte bound', mode: 'spawn', asks: [['per_heavy', 'ses_attr_heavy', 'permission']],
    scenario: { ...silent(['ses_attr_heavy']), events: [openCodeSyntheticTurn([step('ses_attr_heavy', 0, 'x'.repeat(4_000_000)),
      step('ses_attr_heavy', 1, 'x'.repeat(4_000_000)), ...asked('per_heavy', 'ses_attr_heavy', { metadata: { padding: 'y'.repeat(400_000) } })])] } },
  { path: 'the bound session between turns, past the idle bound', mode: 'spawn', turns: 2, readMarker: 'ses_attr_read',
    asks: [['per_between', root, 'permission']],
    scenario: { events: [[...openCodeSyntheticTurn([]), ...Array.from({ length: 600 }, (_, index) => step(root, index)),
      asked('per_between', root)[0]!, step('ses_attr_read', 0), asked('per_between', root)[1]!, ...openCodeSyntheticTurn([], 'msg_synthetic0002')]] } },
  { path: 'a session whose ancestry OpenCode never answers, on an attached server', mode: 'attach', asks: [['per_attached_silent', 'ses_attr_silent', 'permission']],
    scenario: { ...silent(['ses_attr_silent']), events: [openCodeSyntheticTurn(asked('per_attached_silent', 'ses_attr_silent'))] } },
  { path: 'another client\'s session, which OpenCode places under its own root', mode: 'attach', left: true,
    asks: [['per_other_client', 'ses_attr_client', 'permission']],
    scenario: { sessions: { ses_attr_client: { id: 'ses_attr_client' } }, events: [openCodeSyntheticTurn([asked('per_other_client', 'ses_attr_client')[0]!])] } },
];

/** Every native reply OpenCode received, as `[request id, decision]`. */
function replies(requests: readonly Readonly<Record<string, any>>[]) {
  return requests.filter((entry) => entry.kind === 'request').flatMap((entry) => {
    const permission = /\/permission\/([^/]+)\/reply$/u.exec(entry.path);
    if (entry.method === 'POST' && permission) return [[decodeURIComponent(permission[1]!), entry.body.decision]];
    const form = /\/form\/([^/]+)(\/reply)?$/u.exec(entry.path);
    if (form && (entry.method === 'DELETE' || form[2])) return [[decodeURIComponent(form[1]!), entry.method === 'DELETE' ? 'cancel' : 'answer']];
    return [];
  });
}

/** One turn, answering every request it shows; returns the identifiers each shown request carried. */
async function turnOutcome(session: AgentProviderSession, turnId: string) {
  const execution = session.startTurn(openCodeTurn('Work', turnId));
  const shown: unknown[] = [];
  const deadline = setTimeout(() => void Promise.resolve(session.close({ reason: 'other' })).catch(() => undefined), DEADLINE_MS);
  try {
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      const refs = output.event.providerRefs;
      const { status } = await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) });
      shown.push({ id: refs?.requestId, conversationId: refs?.conversationId, source: output.evidence?.source, evidence: output.evidence?.data, status });
    }
  } catch {
    // The deadline closed the session.
  } finally {
    clearTimeout(deadline);
  }
  return shown;
}

for (const row of ROWS) {
  test(`a request from ${row.path} ${row.left ? 'is left for its owner' : 'reaches the application with OpenCode\'s ids and gets only its answer'}`,
    { timeout: 60_000 }, async () => {
      const harness = row.mode === 'spawn' ? await createOpenCodeHarness(row.scenario) : await createOpenCodeAttachHarness(row.scenario);
      const lookedUp = (sessionId: string) => harness.requests().some((entry) => entry.path === `/api/session/${sessionId}`);
      const shown: unknown[] = [];
      let answered: unknown[] = [];
      let disposal: unknown;
      try {
        const session = await harness.createSession();
        for (let turn = 1; turn <= (row.turns ?? 1); turn += 1) {
          if (turn > 1 && row.readMarker) await until(() => lookedUp(row.readMarker!), 'the events between turns to be read');
          shown.push(...await turnOutcome(session, String(turn)));
        }
        if (row.left) await until(() => lookedUp(row.asks[0]![1]), 'OpenCode to be asked where the session belongs');
        await Promise.resolve(session.close({ reason: 'other' })).catch(() => undefined);
        answered = replies(harness.requests());
      } finally {
        disposal = await harness.dispose().then(() => undefined, (error: unknown) => error);
      }
      assert.deepEqual({ shown, replies: answered }, row.left ? { shown: [], replies: [] } : {
        shown: row.asks.map(([id, sessionID, kind]) => ({ id, conversationId: sessionID,
          source: kind === 'permission' ? 'permission.asked' : 'form.created', evidence: { sessionID, requestID: id }, status: 'delivered' })),
        replies: row.asks.map(([id, , kind]) => [id, kind === 'permission' ? 'once' : 'answer']),
      });
      assert.equal(disposal, undefined, 'the instance settled everything it held');
    });
}

/** One turn as `<request id> <what happened>`, answering only `answered`; it stops once `until` opens. */
async function sequence(session: AgentProviderSession, answered: readonly string[], until?: string): Promise<readonly string[]> {
  const execution = session.startTurn(openCodeTurn('Work'));
  const seen: string[] = [];
  const deadline = setTimeout(() => void Promise.resolve(session.close({ reason: 'other' })).catch(() => undefined), DEADLINE_MS);
  try {
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      const { event } = output;
      const id = String(event.providerRefs?.requestId);
      if (event.type === 'request.unavailable') seen.push(`${id} ${event.payload.reason}`);
      if (event.type !== 'request.opened') continue;
      seen.push(`${id} opened`);
      if (id === until) break;
      if (answered.includes(id)) seen.push(`${id} ${(await execution.resolveRequest({ resolution: answerRequest(event.payload.request) })).status}`);
    }
  } catch {
    // The deadline closed the session.
  } finally {
    clearTimeout(deadline);
  }
  return seen;
}

// The runtime accepts no further answer once one was uncertain, so only the next request's opening is observed.
test('a request OpenCode answers "not found" for closes for the application, and the request waiting behind it reaches it', { timeout: 60_000 }, async () => {
  const harness = await createOpenCodeHarness({ unknownRequests: ['per_gone'],
    events: [openCodeSyntheticTurn([asked('per_gone', root)[0]!, ...asked('per_next', root)])] });
  try {
    assert.deepEqual(await sequence(await harness.createSession(), ['per_gone'], 'per_next'),
      ['per_gone opened', 'per_gone delivery_uncertain', 'per_gone withdrawn', 'per_next opened']);
  } finally {
    await harness.dispose();
  }
});

test('a request from a session outside the tree that OpenCode settles itself closes for the application, and the next one opens', { timeout: 60_000 }, async () => {
  const beyond = 'ses_attr_beyond';
  const harness = await createOpenCodeHarness({ sessions: Object.fromEntries(LIMITED.slice(0, -1).map((id) => [id, child(id)])),
    events: [openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: beyond, parentID: root, title: 'Past the limit' } } },
      asked('per_settled_elsewhere', beyond)[0]!,
      { event: { type: 'permission.replied', data: { requestID: 'per_settled_elsewhere', sessionID: beyond, reply: 'reject' } } },
      ...asked('per_after', root)])] });
  try {
    assert.deepEqual(await sequence(await harness.createSession(), ['per_after']),
      ['per_settled_elsewhere opened', 'per_settled_elsewhere withdrawn', 'per_after opened', 'per_after delivered']);
  } finally {
    await harness.dispose();
  }
});

test('the subject of a request from a session outside the tree ends at the outcome its call\'s evidence gives: a failing exit fails it', { timeout: 60_000 }, async () => {
  const beyond = 'ses_attr_beyond';
  const call = { sessionID: beyond, assistantMessageID: 'msg_beyond', id: 'call_beyond' };
  const harness = await createOpenCodeHarness({ sessions: Object.fromEntries(LIMITED.slice(0, -1).map((id) => [id, child(id)])),
    events: [openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: beyond, parentID: root, title: 'Past the limit' } } },
      ...asked('per_beyond_exit', beyond, { source: { type: 'tool', messageID: 'msg_beyond', id: 'call_beyond' } }),
      { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'Exited with code 2' }],
        metadata: { status: 'completed', exit: 2, truncated: false }, executed: true } } },
    ])] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), answerRequest);
    assert.deepEqual(events.flatMap((event) => (event.type === 'item.completed' ? [[event.payload.itemKind, event.payload.status]] : [])),
      [['command_execution', 'failed']]);
  } finally {
    await harness.dispose();
  }
});

test('an attached close gives a request it passed on unattributed between turns OpenCode\'s refusal', { timeout: 60_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ ...silent(['ses_attr_silent']),
    events: [[...openCodeSyntheticTurn([]), asked('per_unattributed_idle', 'ses_attr_silent')[0]!]] });
  try {
    const session = await harness.createSession();
    await sequence(session, []);
    // The provider asks three times, then the request's wait ends and the request goes on unattributed.
    await until(() => harness.requests().filter((entry) => entry.path === '/api/session/ses_attr_silent').length >= 3, 'the lookups', 600);
    await new Promise((resolve) => setTimeout(resolve, OPENCODE_ATTRIBUTION_WAIT_MS + 200));
    await session.close({ reason: 'other' });
    assert.deepEqual(replies(harness.requests()), [['per_unattributed_idle', 'reject']]);
  } finally {
    await harness.dispose();
  }
});
