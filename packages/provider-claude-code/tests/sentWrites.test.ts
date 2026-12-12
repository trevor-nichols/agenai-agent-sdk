// ------------------------------------------------------------------------------------------------
//                sentWrites.test.ts - A write already sent to Claude: the caller's wait, and an error that is not Claude's answer (checklist 7)
// ------------------------------------------------------------------------------------------------
// Once input or a setting reaches Claude Code, only Claude's own answer (or Claude Code's end) decides it. A caller that stops waiting
// ends its own wait at once, while the input stays owned and its receipt tracked; a transport error (a closed pipe) is no answer, so the
// write may yet apply and is never reported refused.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createScriptedClaudeSdk, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { launched, run } from './support/planPeer.js';
import { openRealPeer, until, userFramesIn } from './support/realPeer.js';
import { openTestInstance, sessionConfiguration } from './support/harness.js';

const config = loadClaudeCodeFixture('config');

test('a caller that aborts its wait for a sent steer gets delivery uncertain at once, the input stays owned, and its outcome is reported once it settles', {
  timeout: 40_000 }, async (t) => {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitUser: 'prompt-1' }, { pause: 10_000 }] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) }, true);
  const opened = await peer.session();
  const turn = run(opened, 'turn-steered', 'default').catch(() => []);
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  if (opened.steering.kind !== 'supported') return assert.fail('steering is supported');
  const caller = new AbortController();
  const steering = opened.steering.steerTurn({ turnId: parseAgentTurnId('turn-steered'), parts: [{ type: 'text', text: 'Also this.' }],
    signal: caller.signal } as never);
  await until(async () => userFramesIn(await peer.traffic()).length === 2);
  let settled: { status: string; error?: { code?: string } } | undefined;
  void Promise.resolve(steering).then((result) => { settled = result as typeof settled; });
  caller.abort();
  await until(() => settled !== undefined, 200);
  assert.deepEqual([settled!.status, settled!.error?.code], ['delivery_uncertain', 'claude_code_steering_unconfirmed']);
  assert.equal(userFramesIn(await peer.traffic()).length, 2, 'the input it sent is neither withdrawn nor sent again');
  const reported = () => diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled');
  assert.deepEqual(reported(), [], 'nothing settled it yet');
  await opened.close({ reason: 'shutdown' });
  await turn;
  await until(() => reported().length > 0, 10_000);
  assert.deepEqual(reported().map((entry) => entry.operation), ['steer'], 'its settlement is reported once, naming the call');
});

test('a setting write that fails in transport is accepted, never refused: Claude may yet apply it, so it stays owed until Claude Code\'s observed exit', { timeout: 20_000 }, async (t) => {
  const scripted = createScriptedClaudeSdk([config]);
  const sdk = {
    ...scripted,
    startup: async (params: { options: Record<string, unknown> }) => {
      const warm = await scripted.startup(params as never) as unknown as { query: (prompt: unknown) => object };
      return {
        ...warm,
        query: (prompt: unknown) => new Proxy(warm.query(prompt), { get(target, key, receiver) {
          if (key === 'setModel') return () => Promise.reject(new Error('write EPIPE'));
          const value = Reflect.get(target, key, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        } }),
      };
    },
  };
  const { instance, directory, diagnostics } = await openTestInstance(t, [], { sdk: async () => sdk as never });
  const settled = () => (diagnostics as { reasonCode?: string; operation?: string; outcome?: string }[])
    .filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled').map((entry) => [entry.operation, entry.outcome]);
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-transport'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined } as never);
  if (session.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'model')!;
  const selected = await session.configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'sonnet' } } } as never);
  assert.equal(selected.status, 'accepted');
  await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(settled(), [], 'a rejected write is no answer: it stays owed while Claude Code runs');
  const closing = Date.now();
  await session.close({ reason: 'shutdown' });
  assert.ok(Date.now() - closing < 3_000, 'close joins only what Claude can still answer, never a write no answer will reach');
  await instance.dispose();
  assert.deepEqual(settled(), [], 'the waiting caller already received the unconfirmed outcome');
});
