// ------------------------------------------------------------------------------------------------
//                grokBuildConfigurationFuzz.test.ts - Credential-shaped Grok settings never reach members, via the real adapter
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { GROK_BUILD_OPERATION_CATALOG } from '../src/node/interactionCatalog.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID } from './support/grokBuildAdapterTestHarness.js';
import { GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption, readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildPeerTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';
import { assertNotPublished, inspectPublishedCatalogs, injector, list, rec, runAnsweredTurn, SECRETS, strings, type Rec } from './support/grokBuildPublicationFuzzSupport.js';

const usage = (turn: GrokBuildPeerTurn, model: string) => ({ sessionUpdate: 'turn_completed', prompt_id: turn.promptId,
  usage: { inputTokens: 3, outputTokens: 1, modelCalls: 1, modelUsage: { [model]: {} } } });

test('credential-shaped Grok models, efforts, modes and resumed choices are never shown, and Grok receives its own ids', async (t: TestContext) => {
  const coverage = new Map<string, number>();
  const count = (name: string, reached: number) => coverage.set(name, (coverage.get(name) ?? 0) + reached);
  for (const secret of SECRETS) {
    const next = injector(secret);
    // Grok's own model and effort ids, consistently replaced in its recorded initialize model state.
    const recorded = rec(rec(GROK_BUILD_RECORDED_INITIALIZE().initialize)?._meta)?.modelState;
    const models = list(rec(recorded)?.availableModels);
    const ids = new Map([...new Set([...models.map((model) => model.modelId),
      ...models.flatMap((model) => list(rec(model._meta)?.reasoningEfforts).map((effort) => effort.value))])]
      .filter((id): id is string => typeof id === 'string').map((id) => [id, next.id()]));
    let text = JSON.stringify(recorded);
    for (const [id, injected] of ids) text = text.replaceAll(JSON.stringify(id), JSON.stringify(injected));
    const modelState = JSON.parse(text) as Rec;
    const texts = list(modelState.availableModels).flatMap((model) => [
      ...strings(model, ['name', 'description']), ...list(rec(model._meta)?.reasoningEfforts).flatMap((effort) => strings(effort, ['label', 'description'])),
    ]);
    for (const [holder, key] of texts) holder[key] = `${String(holder[key])} ${next.text()}`;
    const modes = [next.id(), next.id()];
    const choices = { model: next.id(), permission_mode: modes[0]!, reasoning_effort: ids.get('high')! };
    const [switched, turnModel, compactionModel] = [next.id(), next.id(), next.id()];
    count('model and effort ids', ids.size);
    count('model names, effort labels and descriptions', texts.length);
    count('permission modes', modes.length);
    count('resumed selections', Object.keys(choices).length);
    count('model switch and usage models', 3);

    let workspace = '';
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
      effectiveSettings: { ...grokBuildModelState(modelState), permissionModes: ['default', ...modes] },
      configuration: { kind: 'selected', revision: 'grok-configuration-fuzz' as never, catalogRevision: 1,
        selections: Object.entries(choices).map(([key, optionId]) => ({ key, fieldRevision: 1, value: { fieldKind: 'single_select', optionId } })) },
      script: {
        initialize: (advertised) => ({ ...advertised, _meta: { ...(advertised._meta as Rec), modelState } }),
        // A load that names no model: Grok default then cannot restore Grok's own, so the next turn warns.
        sessionLoad: { configOptions: [grokBuildConfigOption('permission_mode', choices.permission_mode)] },
        async onPrompt(turn) {
          const sessionId = GROK_BUILD_TEST_THREAD_ID;
          if (turn.promptId.startsWith('agenai-operation-')) {
            const steps = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>('v1.0.88/compact.json', workspace).turn;
            for (const step of steps) {
              const params = 'notify' in step ? rec(step.notify.params) : undefined;
              if (rec(params?.update)?.sessionUpdate === 'turn_completed') params!.update = { ...rec(params!.update), ...usage(turn, compactionModel) };
            }
            return replayGrokBuildTurn(turn, steps) as never;
          }
          turn.notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'model_changed', model_id: switched } });
          turn.notify('_x.ai/session_notification', { sessionId, update: usage(turn, turnModel) });
          return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
        },
      },
    });
    workspace = harness.workspaceRoot;
    try {
      const session = await harness.openSession();
      assert.equal(session.configuration.kind, 'selectable');
      if (session.configuration.kind !== 'selectable' || session.operations.kind !== 'supported') return;
      const current = (await session.configuration.listConfiguration()).fields.map((field) => field.fieldKind === 'single_select' ? field.currentValue : null);
      assert.deepEqual(current, ['grok-session-choice', 'grok-session-choice', 'grok-session-choice']);
      for (const optionId of ['grok-session-choice', 'grok-default']) {
        assert.equal((await session.configuration.applyConfigurationSelection({ selection: {
          key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId },
        } })).status, 'completed');
      }
      const outputs: AgentProviderOutput[] = [];
      await runAnsweredTurn(session, '5', outputs);
      await runAnsweredTurn(session, '6', outputs);
      await session.operations.invokeOperation({
        invocation: { invocationId: parseAgentOperationInvocationId('grok-build-compaction-fuzz'),
          operationId: GROK_BUILD_OPERATION_CATALOG.operations[0]!.operationId, expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('grok-build-compaction-fuzz'),
        onOutput: (output) => { outputs.push(output); },
      });
      assertNotPublished(await inspectPublishedCatalogs(session, outputs), outputs, secret, 'the configuration');
      assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.warning' ? [output.event.payload.message] : []),
        ["The provider cannot return this session's model to Grok's own value, so the session keeps its current model until another value is chosen."]);
      assert.deepEqual(harness.peer.received.filter((message) => message.method === 'session/set_config_option')
        .map((message) => (message.params as { value?: string }).value), [choices.model, choices.reasoning_effort]);
      assert.deepEqual(harness.peer.launches[0]?.args, ['--permission-mode', choices.permission_mode, 'agent', 'stdio']);
    } finally {
      await harness.cleanup();
    }
  }
  t.diagnostic(`configuration field coverage (injections over ${SECRETS.length} shapes): ${[...coverage].map(([name, n]) => `${name}=${n}`).join(', ')}`);
});
