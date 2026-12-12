// ------------------------------------------------------------------------------------------------
//                childItems.test.ts - A subagent's own text, tools, file changes and todos as items attributed to it
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION,
  select } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_child_items_00000001';
/** Chunks end where no credential can begin, so the credential hold never moves a boundary. */
const TEXT = ['  Reading the\n', 'repository first. \n', '\nDone.'];
const REASONING = ['\n  Weighing two options  ', 'and picking one.\n'];
const CHILD_TODOS = [{ content: '  Survey\n the code ', status: 'completed' }, { content: 'Write the notes', status: 'in_progress' },
  { content: 'Report back', status: 'pending' }];

function event(sessionID: string, type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent {
  return { event: { type, data: { sessionID, ...data } } };
}

function content(sessionID: string, kind: 'text' | 'reasoning', assistantMessageID: string, deltas: readonly string[], ended = true) {
  const data = { assistantMessageID, ordinal: 0 };
  return [event(sessionID, `session.${kind}.started`, data), ...deltas.map((delta) => event(sessionID, `session.${kind}.delta`, { ...data, delta })),
    ...(ended ? [event(sessionID, `session.${kind}.ended`, { ...data, text: deltas.join('') })] : [])];
}

function tool(sessionID: string, assistantMessageID: string, id: string, name: string, input: unknown, result?: Readonly<Record<string, unknown>>) {
  const call = { assistantMessageID, id };
  return [event(sessionID, 'session.tool.input.started', { ...call, name }), event(sessionID, 'session.tool.called', { ...call, input }),
    ...(result ? [event(sessionID, 'session.tool.success', { ...call, ...result })] : [])];
}

function todoWrite(sessionID: string, id: string, todos: readonly Readonly<{ content: string; status: string }>[]) {
  return tool(sessionID, `msg_${id}`, id, 'todowrite', { todos }, { content: [{ type: 'text', text: 'Todos updated' }], metadata: { todos } });
}

const CHILD_PATCH = '*** Begin Patch\n*** Add File: notes/child.md\n+surveyed\n*** End Patch';

/** The root writes its plan, then delegates to a subagent that reasons, answers, adds a file and writes its own todos. */
const delegated: readonly OpenCodeRecordedEvent[] = openCodeSyntheticTurn([
  ...todoWrite(ROOT, 'call_root_todos', [{ content: 'Delegate the survey', status: 'in_progress' }]),
  // Automatic compactions name no input, so only their session tells them apart.
  event(ROOT, 'session.compaction.started', { reason: 'auto' }), event(ROOT, 'session.compaction.ended', { reason: 'auto' }),
  event(CHILD, 'session.created', { parentID: ROOT, title: 'Survey the code' }),
  event(CHILD, 'session.execution.started'),
  event(CHILD, 'session.compaction.started', { reason: 'auto' }), event(CHILD, 'session.compaction.ended', { reason: 'auto' }),
  // A subagent running OpenCode's plan agent: its answer is its own message, never the turn's plan.
  event(CHILD, 'session.step.started', { assistantMessageID: 'msg_child_answer', agent: 'plan' }),
  ...content(CHILD, 'reasoning', 'msg_child_answer', REASONING),
  ...content(CHILD, 'text', 'msg_child_answer', TEXT),
  ...tool(CHILD, 'msg_child_tools', 'call_child_patch', 'patch', { patchText: CHILD_PATCH }, {
    content: [{ type: 'text', text: 'Success. Updated the following files:\nA notes/child.md' }],
    metadata: { files: [{ file: 'notes/child.md', status: 'added', additions: 1, deletions: 0 }], truncated: false } }),
  ...todoWrite(CHILD, 'call_child_todos', CHILD_TODOS),
  event(CHILD, 'session.execution.succeeded'),
]);

interface Observed {
  readonly kind: string;
  readonly conversation: string | undefined;
  readonly native: string | undefined;
  readonly started: number;
  readonly deltas: (readonly [string, string, string | undefined])[];
  ended?: Readonly<{ at: number; status: string; conversation: string | undefined }>;
}

/** Each item the turn started, in order: its kind, references, deltas (stream, text, conversation) and end. */
function observed(events: readonly AgentEvent[]): ReadonlyMap<string, Observed> {
  const items = new Map<string, Observed>();
  events.forEach((entry, index) => {
    if (entry.type === 'item.started') {
      assert.ok(!items.has(entry.payload.itemId), `${entry.payload.itemId} started twice`);
      items.set(entry.payload.itemId, { kind: entry.payload.itemKind, conversation: entry.providerRefs?.conversationId,
        native: entry.providerRefs?.itemId, started: index, deltas: [] });
    } else if (entry.type === 'content.delta') {
      items.get(entry.payload.itemId)?.deltas.push([entry.payload.streamKind, entry.payload.delta, entry.providerRefs?.conversationId]);
    } else if (entry.type === 'item.completed') {
      const item = items.get(entry.payload.itemId);
      assert.ok(item && !item.ended, `${entry.payload.itemId} ended without a start, or twice`);
      item.ended = { at: index, status: entry.payload.status, conversation: entry.providerRefs?.conversationId };
    }
  });
  return items;
}

const of = (items: ReadonlyMap<string, Observed>, conversation: string) => [...items.values()].filter((item) => item.conversation === conversation);

test('a subagent\'s reasoning, text, file change and todos reach the application as its own items, in native order, and leave the turn\'s plan alone',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [delegated] });
    try {
      const { events, outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Delegate'));
      const items = observed(events);
      const child = of(items, CHILD);
      assert.deepEqual(child.map((item) => item.kind),
        ['context_compaction', 'reasoning', 'assistant_message', 'file_change', 'dynamic_tool_call', 'plan']);
      const [, reasoning, text, file, todos, plan] = child;
      assert.deepEqual(reasoning?.deltas, REASONING.map((delta) => ['reasoning_summary', delta, CHILD]), 'exact reasoning chunks');
      assert.deepEqual(text?.deltas, TEXT.map((delta) => ['assistant_text', delta, CHILD]), 'exact text chunks');
      assert.deepEqual([file?.native, todos?.native, plan?.native], ['call_child_patch', 'call_child_todos', 'call_child_todos']);
      const patched = ofType(events, 'item.completed').find((entry) => entry.providerRefs?.itemId === 'call_child_patch')?.payload;
      assert.ok(patched?.itemKind === 'file_change');
      assert.deepEqual(patched.details?.changes.map((change) => change.path), ['notes/child.md']);
      assert.equal(plan?.deltas.map(([, delta]) => delta).join(''), '[x]   Survey\n the code \n[>] Write the notes\n[ ] Report back');
      assert.deepEqual(plan?.deltas.map(([stream, , conversation]) => [stream, conversation]), [['plan_text', CHILD]]);
      assert.deepEqual(child.map((item) => item.ended && [item.ended.status, item.ended.conversation]), child.map(() => ['completed', CHILD]));

      const plans = ofType(events, 'turn.plan.updated');
      assert.deepEqual(plans.map((entry) => [entry.providerRefs?.conversationId, entry.payload.steps.map((step) => [step.text, step.status])]),
        [[ROOT, [['Delegate the survey', 'in_progress']]]], 'the turn\'s plan is the root\'s alone');
      assert.deepEqual(of(items, ROOT).map((item) => item.kind), ['dynamic_tool_call', 'context_compaction']);
      assert.deepEqual(outputs.filter((output) => output.kind === 'artifact'), [], 'a subagent\'s plan-agent answer is not the turn\'s plan');

      const nodes = events.flatMap((entry, index) => entry.type === 'collaboration.updated' ? [[entry.payload.node.status, index] as const] : []);
      const settled = nodes.find(([status]) => status === 'completed')?.[1];
      assert.deepEqual([nodes.at(-1)?.[0], nodes.filter(([status]) => status === 'completed').length], ['completed', 1]);
      assert.ok(settled !== undefined && child.every((item) => item.ended && item.ended.at < settled), 'the node settles on the subagent\'s own end');
    } finally {
      await harness.dispose();
    }
  });

type Act = (session: AgentProviderSession, execution: AgentProviderTurnExecution) => void;

const interrupt: Act = (session, execution) => {
  if (session.interruption.kind === 'supported') void session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' });
};

/** A subagent left mid-answer (its last chunk the start of the instance's key, so held) and mid-command. */
const running: readonly OpenCodeRecordedEvent[] = [
  { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_child_open_inbox', sessionID: ROOT, item: { type: 'user', payload: { text: 'go' } } } } },
  event(ROOT, 'session.execution.started'),
  event(ROOT, 'session.inbox.delivered', { inboxID: 'msg_child_open_inbox' }),
  event(CHILD, 'session.created', { parentID: ROOT, title: 'Survey the code' }),
  event(CHILD, 'session.execution.started'),
  ...content(CHILD, 'text', 'msg_child_open', ['Still reading\n', OPENCODE_TEST_KEY.slice(0, 2)], false),
  ...tool(CHILD, 'msg_child_open', 'call_child_open', 'shell', { command: 'sleep 60' }),
];

/**
 * A cut ends the subagent's work with the turn, its held text resolved and published first. An interrupt OpenCode
 * applied to the bound session only leaves the subagent running in the background: its items end as this turn's
 * segments and its held text waits for the part's next item.
 */
const exits: readonly Readonly<{ name: string; ending: readonly Readonly<Record<string, unknown>>[]; status: 'failed' | 'completed';
  text: string; act?: Act }>[] = [
  { name: 'the event stream drops', ending: [{ dropStream: true }], status: 'failed', text: `Still reading\n${OPENCODE_TEST_KEY.slice(0, 2)}` },
  { name: 'the turn is interrupted', ending: [{ gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: ROOT } } }],
    status: 'completed', text: 'Still reading\n', act: interrupt },
];

for (const exit of exits) {
  test(`a subagent's open items end with its attribution when ${exit.name}`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [[...running, ...exit.ending]] });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Delegate'));
      const events: AgentEvent[] = [];
      let acted = false;
      try {
        for await (const output of execution.outputs) {
          if (output.kind !== 'event') continue;
          events.push(output.event);
          if (output.event.type === 'collaboration.updated' && exit.act && !acted) {
            acted = true;
            exit.act(session, execution);
          }
        }
      } catch { /* the dropped stream fails the turn */ }
      const child = of(observed(events), CHILD);
      assert.deepEqual(child.map((item) => [item.kind, item.ended?.status, item.ended?.conversation]),
        [['assistant_message', exit.status, CHILD], ['command_execution', exit.status, CHILD]]);
      assert.equal(child[0]?.deltas.map(([, delta]) => delta).join(''), exit.text);
      const node = ofType(events, 'collaboration.updated').at(-1)?.payload.node;
      assert.equal(node?.status, 'running', 'the subagent reported no end of its own');
    } finally {
      await harness.dispose();
    }
  });
}

test('a subagent\'s request on a call OpenCode never reported asks on a subject of the subagent\'s, closed when OpenCode settles it', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    event(CHILD, 'session.created', { parentID: ROOT, title: 'Survey the code' }),
    event(CHILD, 'session.execution.started'),
    event(CHILD, 'permission.asked', { id: 'per_child_unnamed', action: 'external_directory', resources: ['/tmp/*'], save: [] }),
    // Another client answered it.
    event(CHILD, 'permission.replied', { requestID: 'per_child_unnamed', reply: 'once' }),
    ...content(CHILD, 'text', 'msg_child_after', ['Carrying on.']),
    event(CHILD, 'session.execution.succeeded'),
  ])] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Delegate'), () => 'skip');
    const [subject, text] = of(observed(events), CHILD);
    assert.deepEqual([subject?.kind, subject?.ended?.status, subject?.ended?.conversation, text?.kind], ['dynamic_tool_call', 'canceled', CHILD, 'assistant_message']);
    assert.ok(subject?.ended && text && subject.ended.at < text.started, 'the subject closes with the request, before the subagent goes on');
  } finally {
    await harness.dispose();
  }
});

test('a request a subagent opens names that subagent\'s own tool item, never a second one, and its text keeps OpenCode\'s chunks', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['nested-subagents-interrupt'] });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Delegate'));
    const events: AgentEvent[] = [];
    const decisions = ['always', 'once'];
    let interrupted: Promise<unknown> | undefined;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type !== 'request.opened') continue;
      if (decisions.length > 0) await execution.resolveRequest({ resolution: select(output.event.payload.request, decisions.shift()!) });
      else interrupted = Promise.resolve(interrupt(session, execution));
    }
    await interrupted;
    const items = observed(events);
    const shell = 'call_0l2MvSAQEfiLogwwTHxd17Yf';
    const asked = ofType(events, 'request.opened').find((entry) => entry.providerRefs?.itemId === shell);
    const request = asked?.payload.request;
    const subject = request?.requestKind === 'approval' && request.subject && 'itemId' in request.subject ? request.subject.itemId : undefined;
    const named = [...items].filter(([, item]) => item.native === shell);
    assert.equal(named.length, 1, 'one item for the subagent\'s shell call');
    assert.deepEqual([subject, named[0]?.[1].kind, named[0]?.[1].conversation], [named[0]?.[0], 'command_execution', asked?.providerRefs?.conversationId]);
    assert.equal(named[0]?.[1].ended?.conversation, asked?.providerRefs?.conversationId);

    const natives = readOpenCodeRecording('nested-subagents-interrupt').map((entry) => entry.event);
    const [explore, nester] = ['ses_e114b3cd6ffeLw1JeAoA1Y8rg0', 'ses_e114b4650ffdZ84cg06FQi79HM'];
    const answers = new Map<string, readonly string[]>();
    for (const sessionId of [explore, nester]) {
      const streamed = natives.filter((native) => native.type === 'session.text.delta' && native.data.sessionID === sessionId)
        .map((native) => native.data.delta).join('');
      const ended = natives.find((native) => native.type === 'session.text.ended' && native.data.sessionID === sessionId)?.data.text;
      // As the scripted server sends it; an ended text that does not extend the stream is published whole as the next item.
      const final = typeof ended === 'string' ? ended.replaceAll('/srv/agenai/workspace', harness.workspace) : undefined;
      answers.set(sessionId, final === undefined || final.startsWith(streamed) ? [final ?? streamed] : [streamed, final]);
      const texts = of(items, sessionId).filter((item) => item.kind === 'assistant_message');
      assert.deepEqual(texts.map((item) => item.deltas.map(([, delta]) => delta).join('')), answers.get(sessionId));
    }
    assert.deepEqual([of(items, explore), of(items, nester)].map((own) => own.map((item) => item.kind)),
      [['dynamic_tool_call', ...answers.get(explore)!.map(() => 'assistant_message')], ['collaboration_tool_call', ...answers.get(nester)!.map(() => 'assistant_message')]],
      'each subagent\'s tool, then its answer');
  } finally {
    await harness.dispose();
  }
});
