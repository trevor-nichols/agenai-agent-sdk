// ------------------------------------------------------------------------------------------------
//                modeWriteOwner.test.ts - Every public permission-mode write keeps its caller's owner to the sender
// ------------------------------------------------------------------------------------------------
// The mode controller hands each write to the runtime's forwarding, whose owner parameter defaults to the background owner; the
// provenance census cannot tell a dropped owner at that hand-off apart from the reapply that relies on the default. This is the public
// guard (review 13 A): on both routes, each selectable mode and a plan turn's setter whose caller left is reported exactly once when
// Claude answers, which a write sent for the background owner never is.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { launched } from './support/planPeer.js';
import { openRealPeer, until } from './support/realPeer.js';

const late = (diagnostics: readonly ClaudeCodeDiagnostic[]) => diagnostics
  .filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled').map((entry) => `${entry.operation}:${entry.outcome}`);
const sent = async (traffic: () => Promise<readonly { in?: string }[]>) => (await traffic()).filter((entry) => entry.in?.includes('"set_permission_mode"')).length;

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  for (const [from, to] of [['default', 'acceptEdits'], ['acceptEdits', 'manual'], ['default', 'dontAsk'], ['default', 'plan'], ['default', 'auto']] as const) {
    test(`${route}: a ${to} selection from ${from} whose caller aborts is reported once when Claude answers`, { timeout: 30_000 }, async (t) => {
      const diagnostics: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [launched(from)] },
        steps: [{ awaitControl: 'set_permission_mode' }, { pause: 1_200 }, { respond: 'set_permission_mode' }] },
      { onDiagnostic: (entry) => diagnostics.push(entry), limits: { interruptGraceMs: 500 } }, direct);
      const opened = await peer.session();
      if (opened.configuration.kind !== 'selectable') return assert.fail('selectable');
      const catalog = await opened.configuration.listConfiguration();
      const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
      const offered = field.fieldKind === 'single_select' ? field.options.map((option) => option.optionId) : [];
      assert.ok(offered.includes(to), `${to} is offered: ${offered.join()}`);
      const caller = new AbortController();
      const applying = Promise.resolve(opened.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode',
        expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: to } },
      signal: caller.signal } as never)).then((result) => (result as { status: string }).status, (error: Error) => error.name);
      await until(async () => (await sent(peer.traffic)) === 1);
      caller.abort();
      const status = await applying;
      await until(() => late(diagnostics).length > 0, 6_000).catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      await opened.close({ reason: 'shutdown' });
      assert.equal(status, 'accepted');
      assert.deepEqual(late(diagnostics).filter((entry) => entry.startsWith('mode:')), ['mode:answered']);
    });
  }

  test(`${route}: a plan turn's setter whose reader leaves before Claude answers is reported once when Claude answers`, { timeout: 30_000 }, async (t) => {
    const diagnostics: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
      steps: [{ awaitControl: 'set_permission_mode' }, { pause: 1_200 }, { respond: 'set_permission_mode' },
        { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' }] },
    { onDiagnostic: (entry) => diagnostics.push(entry), limits: { interruptGraceMs: 500 } }, direct);
    const opened = await peer.session();
    const caller = new AbortController();
    const it = opened.startTurn({ turnId: parseAgentTurnId('plan-left'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Plan.' }],
      signal: caller.signal } as never).outputs[Symbol.asyncIterator]();
    const pulled = it.next().then((next) => (next.done ? 'done' : 'output'), (error: Error) => error.name);
    await until(async () => (await sent(peer.traffic)) === 1);
    caller.abort();
    await pulled;
    await until(() => late(diagnostics).some((entry) => entry.startsWith('mode_plan:')), 6_000).catch(() => undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    await opened.close({ reason: 'shutdown' });
    assert.deepEqual(late(diagnostics).filter((entry) => entry.startsWith('mode_plan:')), ['mode_plan:answered']);
  });
}
