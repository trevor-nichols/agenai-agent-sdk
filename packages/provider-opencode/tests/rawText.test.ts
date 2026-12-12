// ------------------------------------------------------------------------------------------------
//                rawText.test.ts - OpenCode's own text reaching the application as written, unless a policy says otherwise (D33)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAgentEnvironmentId, type AgentConfigurationCatalog, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeProviderOptions } from '../src/node/index.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { displayCatalogs, displayRecording, NATIVE_TEXT, PADDED_ITEMS } from './support/displayRecording.js';
import { createOpenCodeHarness, ofType, openCodeTurn, runOpenCodeTurn, select } from './support/harness.js';

type DisplayPolicy = NonNullable<OpenCodeProviderOptions['displayPolicy']>;

/** The deltas of the first item of each kind the turn started, which are the padded recording's own. */
function paddedDeltas(events: readonly AgentEvent[]): readonly (readonly string[])[] {
  return PADDED_ITEMS.map(({ kind }) => {
    const itemId = ofType(events, 'item.started').find((event) => event.payload.itemKind === kind)?.payload.itemId;
    return ofType(events, 'content.delta').filter((event) => event.payload.itemId === itemId).map((event) => event.payload.delta);
  });
}

async function labels(session: AgentProviderSession, key: string): Promise<Readonly<Record<string, string>>> {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return {};
  const catalog: AgentConfigurationCatalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((candidate) => candidate.key === key);
  assert.ok(field?.fieldKind === 'single_select');
  return Object.fromEntries(field.options.map((option) => [option.optionId, option.label]));
}

for (const [run, displayPolicy] of [['no display policy', undefined], ['an identity display policy', (value: string) => value]] as const) {
  test(`with ${run}, OpenCode's padded and multiline text reaches the application as OpenCode wrote it, trimmed only where the protocol requires`,
    { timeout: 30_000 }, async () => {
      const harness = await createOpenCodeHarness({ events: [displayRecording()], catalogs: displayCatalogs() },
        displayPolicy ? { options: { displayPolicy } } : {});
      try {
        const session = await harness.createSession();
        const events = await runOpenCodeTurn(session, openCodeTurn('Plan, ask and delegate'), (request) =>
          request.requestKind === 'approval' ? select(request, 'once') : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' });
        const question = ofType(events, 'request.opened').map((event) => event.payload.request).find((request) => request.requestKind === 'elicitation');
        assert.ok(question?.requestKind === 'elicitation');
        assert.equal(question.prompt, `OpenCode asks: ${NATIVE_TEXT.formTitle}`);
        assert.deepEqual(question.fields.map(({ fieldId: _fieldId, ...field }) => field), [{
          kind: 'single_select', label: NATIVE_TEXT.fieldTitle, description: NATIVE_TEXT.fieldDescription, required: false, sensitivity: 'ordinary',
          options: NATIVE_TEXT.options.map(({ label, description }, index) => ({ value: `choice-${index + 1}`, label, description })), allowOther: true,
        }]);
        const plugin = ofType(events, 'item.completed').map(({ payload: { itemId: _itemId, ...item } }) => item)
          .filter((item) => item.title === NATIVE_TEXT.pluginTool);
        // Item details are canonical protocol text (no surrounding whitespace); the item title is not.
        assert.deepEqual(plugin, [{ status: 'completed', title: NATIVE_TEXT.pluginTool, itemKind: 'dynamic_tool_call',
          details: { toolName: NATIVE_TEXT.pluginTool.trim(), actionSummary: NATIVE_TEXT.pluginQuery.trim(), success: true } }]);
        const nodes = ofType(events, 'collaboration.updated').map((event) => event.payload.node);
        const subagent = NATIVE_TEXT.subagentTitle.trim();
        assert.deepEqual([...new Set(nodes.map((node) => JSON.stringify([node.title, node.objective])))], [JSON.stringify([subagent, subagent])]);
        assert.deepEqual(paddedDeltas(events).map((deltas) => deltas.join('')), PADDED_ITEMS.map(({ deltas }) => deltas.join('')));
        assert.deepEqual(paddedDeltas(events)[0], NATIVE_TEXT.textDeltas);
        assert.equal(ofType(events, 'turn.plan.updated')[0]?.payload.steps[0]?.text, NATIVE_TEXT.todo);
        assert.deepEqual(await labels(session, 'agent'), { build: NATIVE_TEXT.agentName, 'opencode-default': `OpenCode default (${NATIVE_TEXT.agentName})`, plan: 'Plan' });
        const models = await labels(session, 'model');
        assert.deepEqual([models['openai/gpt-6.1-terra'], models['opencode-default']],
          [NATIVE_TEXT.modelName.trim(), `OpenCode default (${NATIVE_TEXT.defaultModelName})`]);
        assert.equal(session.environment.kind, 'read');
        if (session.environment.kind !== 'read') return;
        const environment = await session.environment.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('display') });
        const skills = environment.content.kind === 'available' ? environment.content.catalog.content.filter((entry) => entry.kind === 'skill') : [];
        assert.equal(skills.find((skill) => skill.name === 'OpenCode')?.summary, NATIVE_TEXT.skillDescription.trim());
      } finally {
        await harness.dispose();
      }
    });
}

test('an account label OpenCode wrote over two lines is reported on one line, the only form the runtime takes', async () => {
  const integrations = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations as { data: Record<string, unknown>[] };
  const account = { type: 'credential', id: 'cred_display0001', label: ' Compte\ntravail ', method: 'oauth', key: 'sk-proj-FakeDisplayKey000' };
  const harness = await createOpenCodeHarness({ events: ['native-turn'],
    integrations: { ...integrations, data: integrations.data.map((entry) => ({ ...entry, connections: entry.id === 'openai' ? [account] : [] })) } },
  { driverConfiguration: { credentials: 'harness-login' } });
  try {
    const { checkedAt: _checkedAt, ...state } = await harness.instance.authenticationState!.read();
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login', accountLabel: 'Compte travail' });
  } finally {
    await harness.dispose();
  }
});

test('OpenCode default bounds OpenCode\'s own name so the whole label is the protocol\'s 200 characters', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs: displayCatalogs('é'.repeat(250)) });
  try {
    assert.equal((await labels(await harness.createSession(), 'model'))['opencode-default'], `OpenCode default (${'é'.repeat(181)})`);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode default stays within the label bound for a name outside the Basic Multilingual Plane', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs: displayCatalogs('𝔐'.repeat(95)) });
  try {
    assert.equal((await labels(await harness.createSession(), 'model'))['opencode-default'], `OpenCode default (${'𝔐'.repeat(90)})`);
  } finally {
    await harness.dispose();
  }
});

test('a policy refusing OpenCode\'s default names makes OpenCode default plain, while the same names stay on their own options', async () => {
  const asked = new Set<string>();
  const displayPolicy: DisplayPolicy = (value, context) => {
    if (context.kind !== 'display' || context.field !== 'configuration.default') return value;
    asked.add(JSON.stringify([value, context]));
    return /[^\x20-\x7e]|\//u.test(value) ? undefined : value;
  };
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs: displayCatalogs() }, { options: { displayPolicy } });
  try {
    const session = await harness.createSession();
    const [agents, models] = [await labels(session, 'agent'), await labels(session, 'model')];
    assert.deepEqual([agents['opencode-default'], models['opencode-default']], ['OpenCode default', 'OpenCode default']);
    assert.deepEqual([agents.build, models['openai/gpt-6.1-terra']], [NATIVE_TEXT.agentName, NATIVE_TEXT.modelName.trim()]);
    const context = { field: 'configuration.default', kind: 'display', providerKey: 'opencode' };
    assert.deepEqual([...asked].sort(), [JSON.stringify([NATIVE_TEXT.agentName, context]), JSON.stringify([NATIVE_TEXT.defaultModelName, context])]);
  } finally {
    await harness.dispose();
  }
});
