// ------------------------------------------------------------------------------------------------
//                credentialLifetime.test.ts - Credential changes across public execution boundaries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseAgentTurnId, type AgentCollaborationId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { InteractionUpdate, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk, type CursorFixture } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { fixture } from './support/recordings.js';
import { key, ordinary, task, child } from './support/credentialLifetime.js';

test('a waiting child holds a split credential until after the next turn boundary', { timeout: 10_000 }, async () => {
  async function replay(value: string) {
    const updates = (text: string) => ({
      ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text },
    }) as const satisfies InteractionUpdate;
    const rows = [
      { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args: child } } },
      { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: {
        type: 'task', args: child, result: { status: 'success', value: { isBackground: true, backgroundReason: 'unspecified', agentId: 'child-1' } },
      } } },
      { source: 'delta', payload: updates(`progress ${value.slice(0, 10)}`) },
    ] as const satisfies CursorFixture['rows'];
    const native = createScriptedCursorSdk({ ...fixture, rows, recordedStream: false }, { ordered: true });
    const next = createScriptedCursorSdk({ ...fixture, rows: [], recordedStream: false }, { ordered: true });
    const policies: string[] = [];
    const callbacks: NonNullable<SendOptions['onDelta']>[] = [];
    const { registry, instance } = await open({ credentials: { apiKey: key },
      displayPolicy(text, { field }) { if (field === 'task.progress') policies.push(text); return text; },
      sdk: async () => ({ ...native, Agent: { ...native.Agent, async create(options) {
        const agent = await native.Agent.create(options);
        const followup = await next.Agent.create(options);
        return { ...agent, async send(message, options) {
          const destination = callbacks.length ? followup : agent;
          if (options?.onDelta) callbacks.push(options.onDelta);
          return destination.send(message, options);
        } };
      } } }),
    });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const first = events(await collect(session.startTurn(turn).outputs));
      await callbacks[0]!({ update: updates(`${value.slice(10)} finished ${key.slice(0, 4)}`) });
      const second = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:background-next') }).outputs));
      await callbacks[1]!({ update: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args: child, result: {
        status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', agentId: 'child-1' },
      } } } });
      const third = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:background-final') }).outputs));
      const snapshots = (output: typeof first) => output.flatMap((event) =>
        event.type === 'collaboration.updated' && event.payload.node.progress !== undefined
          ? [[event.payload.node.status, event.payload.node.progress]] : []);
      const output = [...first, ...second, ...third];
      const pieces = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
        && event.providerRefs?.conversationId === 'child-1' ? [event.payload.delta] : []);
      const items = output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message'
        && event.providerRefs?.conversationId === 'child-1' ? [event.providerRefs.itemId] : []);
      assert(items[0]?.endsWith(':step:1'));
      assert(items.slice(1).every((ref) => ref === items[0] + ':continuation'));
      return { first: snapshots(first), second: snapshots(second), third: snapshots(third), policy: policies.join(''),
        content: pieces.join(''), writes: [...native.calls.send, ...next.calls.send] };
    } finally { await registry.dispose(); }
  }
  const control = await replay(ordinary);
  const guarded = await replay(key);
  assert.deepEqual(guarded.first, [['running', 'progress'], ['waiting', 'progress']]);
  assert.deepEqual(guarded.second, [['waiting', 'progress [REDACTED] finished']]);
  assert.deepEqual(guarded.third, [['completed', `progress [REDACTED] finished ${key.slice(0, 4)}`]]);
  assert.equal(guarded.policy, control.policy.replace(ordinary, '[REDACTED]'));
  assert.equal(guarded.content, control.content.replace(ordinary, '[REDACTED]'));
  assert.equal(guarded.content, `progress [REDACTED] finished ${key.slice(0, 4)}`);
  assert.deepEqual(guarded.writes, control.writes);
});

for (const completed of [true, false]) test(
  `cached policy text is guarded again when a login key is learned mid-turn before ${completed ? 'native completion' : 'item teardown'}`,
  { timeout: 10_000 }, async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CURSOR_API_KEY = previous; });
  const warningCodes = ['cursor_subagent_title_credential', 'cursor_subagent_objective_credential', 'cursor_subagent_progress_credential'];
  const identityFor = (value: string, cut: boolean) => cut
    ? ['T'.repeat(180) + value + ' ordinary', 'O'.repeat(3_980) + value + ' ordinary'] as const
    : value.length === 6
    ? ['T'.repeat(194) + value, 'O'.repeat(3_994) + value] as const
    : [`Child using ${value}`, `Review ${value} before writing.`] as const;
  async function replay(loginKey: string, value: string, ordered: boolean, split: boolean, cut: boolean, rewrite = false) {
    const native = createScriptedCursorSdk({ ...fixture, rows: [], recordedStream: false }, { ordered });
    const start = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const verifying = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<void>();
    const childObserved = Promise.withResolvers<AgentCollaborationId>();
    const prefix = loginKey.slice(0, -1);
    const command = `printf 'Bearer ${value}'`;
    const summary = `Compacted ${value} before reuse.`;
    const progress = `progress ${value} [REDACTED] end near ${prefix}`;
    // These mismatching suffixes are beyond the public bounds.
    const [description, prompt] = identityFor(cut ? value.slice(0, 20) : value, cut);
    const taskArgs = { description, prompt, resume: 'known-child' };
    const observed: string[] = [];
    let signedIn = false;
    const { registry, instance } = await open({ credentials: 'harness-login',
      displayPolicy(text, { field }) {
        if (field === 'command.command' || field === 'compaction.summary') {
          observed.push(field + ': ' + text);
          if (rewrite && field === 'command.command') return 'Projected fixed command';
          return 'Projected ' + text;
        }
        return text;
      },
      sdk: async () => ({
        ...native, Cursor: { ...native.Cursor, auth: {
          async status() {
            if (!signedIn) return { status: 'logged-out' };
            verifying.resolve();
            await verified.promise;
            return { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' };
          },
          async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
          async logout() { signedIn = false; },
        } }, Agent: { ...native.Agent, async create(options) {
          const agent = await native.Agent.create(options);
          return { ...agent, async send(message: SDKUserMessage | string, options?: SendOptions) {
            const run = await agent.send(message, options);
            return { ...run, async *stream() {
              const emit = async (type: 'tool-call-started' | 'tool-call-completed') => {
                await options?.onDelta?.({ update: { type, callId: 'cached-command', modelCallId: 'model',
                  toolCall: { type: 'shell', args: { command }, ...(type === 'tool-call-completed'
                    ? { result: { status: 'success', value: { stdout: '', stderr: '', exitCode: 0, signal: '', executionTime: 1 } } }
                    : {}) } } });
              };
              const taskCall = { ...task, callId: `job-${value}` };
              await options?.onDelta?.({ update: { ...taskCall, type: 'tool-call-started', toolCall: { type: 'task', args: taskArgs } } });
              await emit('tool-call-started');
              const emitChild = (text: string, type: 'text-delta' | 'thinking-delta') =>
                options?.onDelta?.({ update: { ...taskCall, type: 'tool-call-delta', taskUpdate: { type, text } } });
              if (split) {
                const at = 'progress '.length + Math.floor(value.length / 2);
                await emitChild(progress.slice(0, at), 'thinking-delta');
                await emitChild(progress.slice(at), 'text-delta');
              } else await emitChild(progress, 'text-delta');
              await options?.onDelta?.({ update: { type: 'summary-started' } });
              await options?.onDelta?.({ update: { type: 'summary', summary } });
              start.resolve();
              await resume.promise;
              await emitChild(' more', 'text-delta');
              await options?.onDelta?.({ update: { type: 'summary-completed' } });
              if (completed) await emit('tool-call-completed');
              await options?.onDelta?.({ update: { ...taskCall, type: 'tool-call-completed', toolCall: {
                type: 'task', args: taskArgs, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
              } } });
              yield* run.stream();
            } };
          } };
        } },
      }),
    });
    const outputs: AgentProviderOutput[] = [];
    const identityWarnings = () => events(outputs).filter((event) => event.type === 'runtime.warning')
      .filter(({ payload }) => warningCodes.includes(payload.code));
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const consuming = (async () => {
        for await (const output of session.startTurn(turn).outputs) {
          outputs.push(output);
          if (output.kind === 'event' && output.event.type === 'collaboration.updated' &&
            output.event.payload.node.progress?.endsWith(prefix)) {
            childObserved.resolve(output.event.payload.node.collaborationId);
          }
        }
      })();
      const [, childId] = await Promise.all([start.promise, childObserved.promise]);
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('missing login');
      const loginOutputs = collect(auth.start({ attemptId: 'attempt:while-running', flow: 'browser' }));
      await Promise.race([verifying.promise, loginOutputs]);
      await setImmediate();
      const warningBeforeConfirmation = identityWarnings().map(({ payload }) => payload.code);
      verified.resolve();
      const login = await loginOutputs;
      assert.deepEqual(login.flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []), ['completed']);
      if (session.collaboration.kind !== 'supported') throw new Error('missing collaboration');
      const inspected = await session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } });
      assert.deepEqual(inspected, events(outputs).findLast((event) => event.type === 'collaboration.updated')?.payload.node);
      resume.resolve();
      await consuming;
      const final = events(outputs).find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      const childEvents = events(outputs).filter((event) => event.type === 'collaboration.updated');
      assert(childEvents.every((event) => event.payload.node.collaborationId === childId));
      assert(childEvents.every((event) => event.providerRefs?.itemId === `job-${value}`));
      assert(!childId.includes(value));
      assert.equal(final?.type === 'item.completed' && final.payload.status, completed ? 'completed' : 'failed');
      const compacted = events(outputs).find((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction');
      assert(compacted?.type === 'item.completed' && compacted.payload.itemKind === 'context_compaction');
      const inspectedAfter = await session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } });
      assert.deepEqual(inspectedAfter, childEvents.at(-1)?.payload.node);
      const warning = identityWarnings();
      const terminal = events(outputs).findLast((event) => event.type === 'turn.completed');
      return {
        projected: [
          final?.type === 'item.completed' && final.payload.itemKind === 'command_execution'
            ? final.payload.details?.commandSummary : undefined,
          compacted.payload.summary, compacted.payload.details?.summaryPreview,
          inspectedAfter.progress,
          ...childEvents.filter((event) => event.payload.node.progress?.endsWith(' more'))
            .map(({ payload }) => payload.node.progress),
        ],
        identity: [...childEvents.map((event) => event.payload.node), inspected, inspectedAfter]
          .map(({ title, objective }) => [title, objective]),
        warning, warningBeforeConfirmation, childId, childRef: childEvents[0]?.providerRefs?.itemId, outcome: terminal?.payload.outcome,
        effects: native.calls.effects, policy: observed, writes: native.calls.send,
      };
    } finally { verified.resolve(); resume.resolve(); await registry.dispose(); }
  }
  let cases = 0;
  const longKey = 'test-value-0000-loginkey-progress';
  const identities = [{ loginKey: 'S8k41X', cut: false }, { loginKey: longKey, cut: false }, { loginKey: longKey, cut: true }];
  for (const { loginKey, cut } of identities) for (const ordered of [false, true]) for (const split of [false, true]) {
    const twin = 'Q'.repeat(loginKey.length);
    const prefix = loginKey.slice(0, -1);
    const control = await replay(loginKey, twin, ordered, split, cut);
    const guarded = await replay(loginKey, loginKey, ordered, split, cut);
    assert.deepEqual(guarded.policy, [
      `command.command: printf 'Bearer ${loginKey}'`,
      `compaction.summary: Compacted ${loginKey} before reuse.`,
    ]);
    const progress = `progress [REDACTED] [REDACTED] end near ${prefix}`;
    const expected = control.projected.map((text) => text?.replaceAll(twin, '[REDACTED]'));
    if (!completed) expected[0] = `Projected printf 'Bearer ${loginKey}'`;
    assert.deepEqual(guarded.projected, expected);
    assert.deepEqual(guarded.projected, [
      `Projected printf 'Bearer ${completed ? '[REDACTED]' : loginKey}'`, 'Projected Compacted [REDACTED] before reuse.',
      'Projected Compacted [REDACTED] before reuse.',
      progress + ' more', progress + ' more', progress + ' more',
    ]);
    for (const [result, value] of [[control, twin], [guarded, loginKey]] as const) {
      const [title, objective] = identityFor(cut ? value.slice(0, 20) : value, cut);
      for (const labels of result.identity) assert.deepEqual(labels, [title.slice(0, 200), objective.slice(0, 4_000)]);
      assert.equal(result.outcome, 'completed');
      assert(!result.effects.includes('cancel'));
    }
    assert.deepEqual(control.warning, []);
    assert.deepEqual(control.warningBeforeConfirmation, []);
    assert.deepEqual(guarded.warningBeforeConfirmation, warningCodes, 'warn while Cursor is still confirming login and its run has not sent another update');
    assert.deepEqual(guarded.warning.map(({ payload }) => payload.code), warningCodes);
    assert(guarded.childRef);
    for (const warning of guarded.warning) {
      assert.equal(warning.payload.context?.operation, guarded.childId);
      assert.equal(warning.providerRefs?.itemId, guarded.childRef);
      assert(!JSON.stringify(warning.payload).includes(loginKey));
    }
    assert.deepEqual(guarded.writes, control.writes);
    cases++;
  }
  assert.equal(cases, 12);
  if (completed) for (const ordered of [false, true]) {
    const guarded = await replay(longKey, longKey, ordered, false, false, true);
    const control = await replay(longKey, 'Q'.repeat(longKey.length), ordered, false, false, true);
    assert.equal(control.projected[0], 'Projected fixed command');
    assert.equal(guarded.projected[0], control.projected[0]);
  }
});
