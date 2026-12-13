// ------------------------------------------------------------------------------------------------
//                credentialLifetimeTasks.test.ts - Published Task fields across inspection, login and disposal
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId, type AgentCollaborationId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { InteractionUpdate, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk, type CursorFixture } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { referenceBounded } from './support/d56Oracle.js';
import { fixture } from './support/recordings.js';
import { key, task, child } from './support/credentialLifetime.js';

test('inspecting the last published Task while its progress is unread preserves the turn', { timeout: 10_000 }, async (t) => {
  const inheritedKey = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (inheritedKey !== undefined) process.env.CURSOR_API_KEY = inheritedKey; });
  const loginKeys = ['S8k41X', 'X4k98RT2', 'test-value-0000-loginkey-progress'];
  let cases = 0;
  for (const loginKey of loginKeys) for (const ordered of [false, true]) for (const value of ['Q'.repeat(loginKey.length), loginKey]) {
    let signedIn = false;
    const original = { description: 'T'.repeat(200 - value.length) + value,
      prompt: 'O'.repeat(4_000 - value.length) + value, resume: 'inspection-child' };
    const afterLogin = [0, 1].map((overflow) => ({
      description: 'T'.repeat(190 + overflow) + value,
      prompt: 'O'.repeat(3_990 + overflow) + value, resume: `post-login-child-${overflow}`,
    }));
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const native = createScriptedCursorSdk({ ...fixture, rows: [], recordedStream: false }, { ordered });
    const { registry, instance } = await open({ credentials: 'harness-login', sdk: async () => ({
      ...native, Cursor: { ...native.Cursor, auth: {
        async status() {
          return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' };
        },
        async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
        async logout() { signedIn = false; },
      } },
      Agent: { ...native.Agent, async create(options) {
        const agent = await native.Agent.create(options);
        return { ...agent, async send(message: SDKUserMessage | string, options?: SendOptions) {
          const run = await agent.send(message, options);
          return { ...run, async *stream() {
            const call = { callId: 'inspection-task', modelCallId: 'model' };
            const emit = (update: InteractionUpdate) => options?.onDelta?.({ update });
            await emit({ ...call, type: 'tool-call-started', toolCall: { type: 'task', args: original } });
            await emit({ ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: `progress ${value} end` } });
            await emit({ ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: ' queued' } });
            queued.resolve();
            await resume.promise;
            await emit({ ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: ' more' } });
            await emit({ ...call, type: 'tool-call-completed', toolCall: { type: 'task', args: original,
              result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
            } });
            for (const args of afterLogin) {
              await emit({ ...call, callId: args.resume, type: 'tool-call-completed', toolCall: { type: 'task', args,
                result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
              } });
            }
            yield* run.stream();
          } };
        } };
      } },
    }) });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const outputs: AgentProviderOutput[] = [];
      const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
      let childId: AgentCollaborationId;
      for (;;) {
        const next = await reader.next();
        assert(!next.done, 'expected a Task before turn completion');
        outputs.push(next.value);
        if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') {
          childId = next.value.event.payload.node.collaborationId;
          break;
        }
      }
      await queued.promise;
      const auth = instance.adapter.authentication;
      assert(auth.kind === 'supported' && session.collaboration.kind === 'supported');
      const login = await collect(auth.start({ attemptId: 'attempt:paused-child', flow: 'browser' }));
      assert(login.some((output) => output.kind === 'authentication' && output.progress.status === 'completed'));
      const snapshot = await session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } });
      const guarded = value === loginKey ? '[REDACTED]' : value;
      assert.equal(snapshot.progress, `progress ${value} end queued`);
      assert.deepEqual([snapshot.title, snapshot.objective], [original.description, original.prompt]);
      resume.resolve();
      for (;;) {
        const next = await reader.next();
        if (next.done) break;
        outputs.push(next.value);
      }
      const observed = events(outputs);
      const updates = observed.flatMap((event) => event.type === 'collaboration.updated'
        && event.payload.node.collaborationId === childId ? [event.payload.node] : []);
      assert(updates.some(({ progress }) => progress === `progress ${value} end`), 'deliver the earlier unread progress');
      assert.deepEqual(updates.find(({ progress }) => progress === `progress ${value} end queued`), snapshot,
        'deliver the exact progress snapshot published before login');
      assert(updates.every(({ title, objective }) => title === original.description && objective === original.prompt));
      assert.equal(updates.at(-1)?.status, 'completed');
      assert.equal(updates.at(-1)?.progress, `progress ${guarded} end queued more`);
      assert(observed.some((event) => event.type === 'turn.completed' && event.payload.outcome === 'completed'));
      for (const args of afterLogin) {
        const newChild = observed.filter((event) => event.type === 'collaboration.updated'
          && event.providerRefs?.conversationId === args.resume);
        assert(newChild.length >= 2, 'expected both first and terminal Task observations');
        const labels = [referenceBounded([args.description], [loginKey], { limit: 200, trim: true }),
          referenceBounded([args.prompt], [loginKey], { limit: 4_000, trim: true })];
        for (const event of newChild) {
          assert.equal(event.type, 'collaboration.updated');
          assert.deepEqual([event.payload.node.title, event.payload.node.objective], labels);
        }
        const last = newChild.at(-1);
        assert(last?.type === 'collaboration.updated' && last.payload.node.outcome?.kind === 'completed');
        const inspected = await session.collaboration.controlCollaboration({
          control: { action: 'inspect', collaborationId: last.payload.node.collaborationId },
        });
        assert.deepEqual([inspected.title, inspected.objective], labels);
      }
      assert.equal(observed.filter((event) => event.type === 'runtime.warning' &&
        event.payload.code.startsWith('cursor_subagent_') && event.payload.code.endsWith('_credential')).length, value === loginKey ? 3 : 0);
    } finally {
      resume.resolve();
      await registry.dispose();
    }
    cases++;
  }
  assert.equal(cases, 12);
});

test('login warns about published Task fields and preserves the exact terminal snapshot', async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CURSOR_API_KEY = previous; });
  const knownLogin = 'test-value-0000-terminal-child';
  const variants = [
    { loginKey: knownLogin, value: knownLogin },
    { loginKey: knownLogin, value: 'Q'.repeat(knownLogin.length) },
    { loginKey: '[REDACTED]', value: fakeKey },
    { loginKey: ' [REDACTED]', value: fakeKey },
  ];
  let cases = 0;
  for (const ordered of [false, true]) for (const { loginKey, value } of variants) {
    const previousText = value === fakeKey ? '[REDACTED]' : value;
    let signedIn = false;
    let sendCount = 0;
    const native = createScriptedCursorSdk({ ...fixture, rows: [], recordedStream: false }, { ordered });
    const { registry, instance } = await open({ credentials: 'harness-login', extraSecretValues: [fakeKey], sdk: async () => ({
      ...native, Cursor: { ...native.Cursor, auth: {
        async status() {
          return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' };
        },
        async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
        async logout() { signedIn = false; },
      } },
      Agent: { ...native.Agent, async create(options) {
        const agent = await native.Agent.create(options);
        return { ...agent, async send(message: SDKUserMessage | string, options?: SendOptions) {
          const run = await agent.send(message, options);
          const ordinal = ++sendCount;
          return { ...run, async *stream() {
            const call = { callId: `terminal-task-${ordinal}`, modelCallId: 'model' };
            const args = { description: `Review ${value}`, prompt: `Inspect ${value}`, resume: `terminal-child-${ordinal}` };
            const emit = (update: InteractionUpdate) => options?.onDelta?.({ update });
            await emit({ ...call, type: 'tool-call-started', toolCall: { type: 'task', args } });
            await emit({ ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: `Progress ${value}` } });
            await emit({ ...call, type: 'tool-call-completed', toolCall: { type: 'task', args,
              result: { status: 'error', error: { message: `Failed with ${value}` } },
            } });
            yield* run.stream();
          } };
        } };
      } },
    }) });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      assert(session.collaboration.kind === 'supported' && instance.adapter.authentication.kind === 'supported');
      const first = events(await collect(session.startTurn(turn).outputs))
        .findLast((event) => event.type === 'collaboration.updated')?.payload.node;
      assert(first?.outcome?.kind === 'failed');
      assert.equal(first.outcome.error.message, `Failed with ${previousText}`);
      assert.equal(first.progress, `Progress ${previousText}`);
      const inspect = () => {
        assert(session.collaboration.kind === 'supported');
        return session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: first.collaborationId } });
      };
      assert.deepEqual(await inspect(), first);
      const login = await collect(instance.adapter.authentication.start({ attemptId: 'attempt:idle-task', flow: 'browser' }));
      assert(login.some((output) => output.kind === 'authentication' && output.progress.status === 'completed'));
      assert.deepEqual(await inspect(), first);
      const resumed = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:after-terminal-login') }).outputs));
      const warnings = resumed.filter((event) => event.type === 'runtime.warning')
        .filter(({ payload }) => payload.code.endsWith('_credential'));
      assert.deepEqual(warnings.map(({ payload }) => [payload.context?.operation, payload.code]),
        value === loginKey ? ['title', 'objective', 'progress', 'outcome_message']
          .map((field) => [first.collaborationId, `cursor_subagent_${field}_credential`]) : []);
      assert(warnings.every((warning) => !JSON.stringify(warning).includes(loginKey)));
      const latest = resumed.findLast((event) => event.type === 'collaboration.updated')?.payload.node;
      assert(latest?.outcome?.kind === 'failed' && latest.collaborationId !== first.collaborationId);
      const guarded = value === loginKey ? '[REDACTED]' : previousText;
      assert.equal(latest.title, `Review ${guarded}`);
      assert.equal(latest.objective, `Inspect ${guarded}`);
      assert.equal(latest.progress, `Progress ${guarded}`);
      assert.equal(latest.outcome.error.message, `Failed with ${guarded}`);
      assert.equal(resumed.at(-1)?.type, 'turn.completed');
      cases++;
    } finally { await registry.dispose(); }
  }
  assert.equal(cases, 8);
});

test('idle close and disposal resolve a detached hold through the guard', async () => {
  const prefix = key.slice(0, 10);
  const agentId = 'native-idle-child';
  const args = { ...child, agentId };
  const rows = [
    { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: { agentId, isBackground: true, backgroundReason: 'agentRequest' } },
    } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: 'Idle: ' + prefix } } },
  ] satisfies CursorFixture['rows'];
  for (const owner of ['session', 'instance'] as const) {
    const sdk = createScriptedCursorSdk({ ...fixture, rows, recordedStream: false, result: { id: 'run-idle', status: 'finished' } });
    const seen: string[] = [];
    const { registry, instance } = await open({ sdk: async () => sdk, credentials: { apiKey: key },
      displayPolicy(text, context) { if (context.field === 'task.progress') seen.push(text); return text; },
    });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      await collect(session.startTurn(turn).outputs);
      assert.equal(seen.join(''), 'Idle: ');
      if (owner === 'session') await session.close({ reason: 'other' });
      else await registry.dispose();
      assert.equal(seen.join(''), 'Idle: ' + prefix);
    } finally { await registry.dispose(); }
  }
});
