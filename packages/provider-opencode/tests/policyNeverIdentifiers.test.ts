// ------------------------------------------------------------------------------------------------
//                policyNeverIdentifiers.test.ts - No display policy can alias, omit or refuse an identifier (D33, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_RECORDINGS, type OpenCodeRecording } from '../src/testing/index.js';
import { drive } from './support/drives.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn,
  openCodeTurn } from './support/harness.js';
import { publishedView } from './support/publishedView.js';

/** A policy that refuses every value, and one that throws on every value; each records what it was asked about. */
function policies(asked: string[]): Readonly<Record<'refusing' | 'throwing', ProviderDisplayPolicy>> {
  return {
    refusing: (_value, context) => { asked.push(context.kind); return undefined; },
    throwing: (_value, context) => { asked.push(context.kind); throw new Error('the policy refuses everything'); },
  };
}

/** Run-seeded digests in the provider's own derived ids (a materialization's usage scope), which differ between runs. */
const unseeded = (value: string) => value.replace(/[0-9a-f]{12,}/gu, '#');

type Seen = Readonly<{ ends: readonly string[]; references: readonly string[]; approvals: readonly string[];
  options: Readonly<Record<string, readonly string[]>>; selected: Readonly<Record<string, readonly string[]>> }>;

async function run(name: OpenCodeRecording, displayPolicy?: ProviderDisplayPolicy): Promise<Seen> {
  const harness = await createOpenCodeHarness({ events: [name] }, displayPolicy ? { options: { displayPolicy } } : {});
  try {
    const { record, session } = await drive(name, (selections) => harness.createSession(openCodeSelectedConfiguration(selections)));
    const events = record.outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []));
    const view = await publishedView(session, record.outputs);
    const options: Record<string, readonly string[]> = {};
    const selected: Record<string, readonly string[]> = {};
    const { configuration } = session;
    // Each field's options from the catalog as it stands (a model's variants follow the model), each chosen and the field
    // set back to its value before the next.
    const choose = async (key: string, optionId: string) => configuration.kind === 'selectable' && await Promise.resolve(configuration
      .applyConfigurationSelection({ selection: { key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } }))
      .then((result) => result.status === 'completed', () => false);
    for (const key of (view.catalog?.fields ?? []).map((field) => field.key)) {
      const field = configuration.kind === 'selectable' ? (await configuration.listConfiguration()).fields.find((entry) => entry.key === key) : undefined;
      if (field?.fieldKind !== 'single_select') continue;
      options[key] = field.options.map((option) => option.optionId).sort();
      // The current value is in effect; a session's choice OpenCode no longer lists is offered only while it is.
      const completed: string[] = [field.currentValue];
      for (const { optionId } of field.options.filter((option) => option.optionId !== field.currentValue)) {
        if (await choose(key, optionId)) completed.push(optionId);
        await choose(key, field.currentValue);
      }
      selected[key] = completed.sort();
    }
    return {
      ends: [...events.flatMap((event) => (event.type === 'turn.completed' ? [`turn ${event.payload.outcome}`] : [])), ...record.results],
      references: [...new Set(events.flatMap((event) => (event.providerRefs ? [unseeded(JSON.stringify(event.providerRefs))] : [])))].sort(),
      approvals: events.flatMap((event) => (event.type === 'request.opened' ? [`${event.providerRefs?.conversationId} ${event.providerRefs?.requestId}`] : [])),
      options, selected,
    };
  } finally {
    await harness.dispose();
  }
}

for (const name of OPENCODE_RECORDINGS) {
  test(`${name}: a policy that refuses every value, and one that throws on every value, leave every reference, approval id and catalog option as `
    + 'with no policy, every option selectable and every turn completed, and are never asked about an identity', { timeout: 120_000 }, async () => {
    const baseline = await run(name);
    assert.deepEqual(baseline.selected, baseline.options, `${name}: with no policy every option is selectable`);
    for (const kind of ['refusing', 'throwing'] as const) {
      const asked: string[] = [];
      const shown = await run(name, policies(asked)[kind]);
      assert.deepEqual(shown, baseline, `${name}, ${kind}`);
      assert.ok(asked.length > 0, `${name}, ${kind}: the policy was asked about display text`);
      assert.deepEqual(asked.filter((entry) => entry !== 'display'), [], `${name}, ${kind}: the policy is never asked about an identity`);
    }
  });
}

test('a warning whose prose the policy refuses by throwing keeps its session reference, verbatim', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([{ event: { type: 'location.shutdown', data: {} } }])] },
    { options: { displayPolicy: () => { throw new Error('the policy refuses all prose'); } } });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const warnings = events.filter((event): event is Extract<AgentEvent, { type: 'runtime.warning' }> => event.type === 'runtime.warning');
    assert.ok(warnings.length > 0, 'OpenCode\'s shutdown is told');
    assert.ok(warnings.every((warning) => warning.providerRefs?.conversationId === OPENCODE_TEST_SESSION), JSON.stringify(warnings.map((w) => w.providerRefs)));
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
