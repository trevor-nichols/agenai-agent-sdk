// ------------------------------------------------------------------------------------------------
//                variantOpening.test.ts - An opening's or a later turn's pair normalized before it is compared with OpenCode's (EP-20261205-001 D1, D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId,
  type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, openCodeTurn,
  runOpenCodeTurn } from './support/harness.js';
import { catalog, codes, ended, modelReads, modelWrites, nextModelRead, NOT_SENT, pair, select, SOL, TERRA, turns, warnings,
  withoutVariant } from './support/variantScene.js';

const opening = (model: string, variant?: string) => openCodeSelectedConfiguration([{ key: 'model', optionId: model },
  ...(variant ? [{ key: 'variant', optionId: variant }] : [])]);
const holding = (model: Readonly<Record<string, string>>) => ({ [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, model } });
const menu = (from: AgentConfigurationCatalog, ref: string) => {
  const field = from.fields.find(({ key }) => key === 'model');
  return field?.fieldKind === 'single_select'
    ? field.options.find(({ optionId }) => optionId === ref)?.dependentOptions?.[0]?.options.map(({ optionId }) => optionId) : undefined;
};

// Spec row: first ordinary turn after spawn or resume. Peer: injected starting record, source-derived resolution, recorded envelope.
test('an opening of Sol with none writes Sol with OpenCode\'s default variant at its first turn and warns there, from a clean session and '
  + 'from a resumed one already holding Sol with none, whose equal pair OpenCode cannot run', async (t) => {
  for (const [label, sessions] of [['clean', undefined], ['resumed', holding(pair(SOL, 'none'))]] as const) {
    await t.test(label, async () => {
      const harness = await createOpenCodeHarness({ ...(sessions ? { sessions } : {}), events: [turns(1, label)], resolveVariants: true });
      try {
        const session = sessions ? await harness.resumeSession(opening(SOL, 'none')) : await harness.createSession(opening(SOL, 'none'));
        const events = await runOpenCodeTurn(session, openCodeTurn('First', '1'));
        assert.deepEqual({ writes: modelWrites(harness.requests), warned: warnings(events), ended: ended(events) }, { writes: [pair(SOL, 'default')],
          warned: [[NOT_SENT, 'openai/gpt-6.1-sol does not offer the variant none, so it was not sent.']], ended: 'completed' });
      } finally {
        await harness.dispose();
      }
    });
  }
});

// Spec rows: branch binding; first ordinary turn after a branch. Peer: source-derived fork copying the parent's pair.
test('a branch of a session holding Sol with none inherits that pair through OpenCode\'s own fork, which carries no model; its opening of '
  + 'Sol with none writes Sol with default at its first turn and warns there', async (t) => {
  const child = 'ses_variant_branch';
  const sessionID = child;
  const harness = await createOpenCodeHarness({ sessions: holding(pair(SOL, 'none')), forkSessionId: child, resolveVariants: true,
    messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_variant_anchor', type: 'user' }] }, events: [[
      { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_variant_child', item: { type: 'user', payload: { text: 'go' } } } } },
      { event: { type: 'session.execution.started', data: { sessionID } } },
      { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_variant_child' } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID } } }]] });
  t.after(harness.dispose);
  const branching = harness.instance.adapter.branching;
  if (branching.kind !== 'through_turn') assert.fail('OpenCode branches through a turn');
  const session = await branching.branchSession({ sessionId: parseAgentSessionId('variant-branch'), workingDirectory: harness.workspace,
    configuration: opening(SOL, 'none'), onBindingCreated: () => undefined,
    source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
      throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor('msg_variant_anchor') } } });
  const events = await runOpenCodeTurn(session, openCodeTurn('First on the branch', '1'));
  const fork = harness.requests().find((entry) => entry.kind === 'request' && entry.method === 'POST' && String(entry.path).endsWith('/fork'));
  assert.deepEqual({ forkBody: Object.keys(fork?.body ?? {}).includes('model'), writes: modelWrites(harness.requests, child), warned: codes(events),
    ended: ended(events) }, { forkBody: false, writes: [pair(SOL, 'default')], warned: [NOT_SENT], ended: 'completed' });
});

test('when OpenCode already holds the normalized pair (Sol with its default) no write follows, and the turn still warns once', async (t) => {
  const harness = await createOpenCodeHarness({ sessions: holding(pair(SOL, 'default')), events: [turns(2, 'held')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.resumeSession(opening(SOL, 'none'));
  const first = await runOpenCodeTurn(session, openCodeTurn('First', '1'));
  const second = await runOpenCodeTurn(session, openCodeTurn('Second', '2'));
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: [codes(first), codes(second)], ended: [ended(first), ended(second)] },
    { writes: [], warned: [[NOT_SENT], []], ended: ['completed', 'completed'] });
});

// Spec row: later ordinary turn. Peer: injected model list change at the turn's post-turn read.
test('a later turn whose catalog read dropped the chosen variant writes the model with default and warns; the turn runs', async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(2, 'later')], resolveVariants: true, modelChanges: [{ models: withoutVariant(TERRA, 'none') }] });
  t.after(harness.dispose);
  const session = await harness.createSession(opening(TERRA, 'none'));
  const before = modelReads(harness.requests);
  harness.armModelChange();
  const first = await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await nextModelRead(harness.requests, before);
  const dropped = async () => !menu(await catalog(session), TERRA)?.includes('none');
  for (let attempt = 0; attempt < 200 && !await dropped(); attempt += 1) await delay(10);
  assert.ok(await dropped(), 'the provider holds the read without none');
  const second = await runOpenCodeTurn(session, openCodeTurn('Still on Terra', '2'));
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: [codes(first), warnings(second)], ended: [ended(first), ended(second)] }, {
    writes: [pair(TERRA, 'none'), pair(TERRA, 'default')],
    warned: [[], [[NOT_SENT, 'openai/gpt-6.1-terra does not offer the variant none, so it was not sent.']]], ended: ['completed', 'completed'] });
});

// Spec: "Notice payload and operation ownership" (D14). Peer: injected starting record.
test('a restored variant no published option names is warned about with a generic phrase, never its native value', async (t) => {
  const harness = await createOpenCodeHarness({ sessions: holding(pair(TERRA, 'zz-unpublished')), events: [turns(2, 'unpublished')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.resumeSession(opening(SOL));
  await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  const restored = await select(session, 'model', 'opencode-default');
  const next = await runOpenCodeTurn(session, openCodeTurn('Back on what it held', '2'));
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: warnings(restored.outputs), next: ended(next) }, {
    writes: [pair(SOL, 'default'), pair(TERRA, 'default')],
    warned: [[NOT_SENT, 'openai/gpt-6.1-terra does not offer the previous variant, so it was not sent.']], next: 'completed' });
  assert.ok(!JSON.stringify(restored.outputs).includes('zz-unpublished'));
});
