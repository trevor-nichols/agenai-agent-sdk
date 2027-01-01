// ------------------------------------------------------------------------------------------------
//                provider.ts - Scripted model selection over the public runtime fake
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';
import { parseControlReceipt, type ControlOptions, type ControlReceiptSchema } from '@agen-ai/provider-kit';
import { buildControlConfiguration, createControlledProvider } from '@agen-ai/provider-kit/node';

type Model = 'fake-model' | 'fake-model-2';
type Selection = Readonly<{ model: Model }>;
export type Options = ControlOptions<'fake-provider'>;

const schema: ControlReceiptSchema<'fake-provider', 'model'> = {
  provider: 'fake-provider',
  fields: {
    model: {
      scope: 'session', earliest: 'before_input',
      destinations: ['createSession.model'], sources: ['session.model'],
      accepts: (value) => value === 'fake-model' || value === 'fake-model-2',
    },
  },
};

export function parseFakeReceipt(value: unknown) {
  return parseControlReceipt(schema, value);
}

export function scriptedProvider(options: Options) {
  const fake = createFakeAgentProvider();
  const counts = { discoveries: 0, writes: 0, readers: 0 };
  const hooks: { omitReport?: boolean; beforeWrite?: () => void; afterWrite?: () => void } = {};
  const controlled = createControlledProvider<'fake-provider', AgentConfigurationCatalog, Selection, 'model'>(options, {
    providerKey: fake.definition.providerKey,
    schema,
    async materialize(definition, current) {
      const native = await fake.driver.materialize(definition);
      return {
        async discover({ signal, check }) {
          counts.discoveries += 1;
          assert.ok(native.configuration);
          const menu = await native.configuration.listConfiguration({ signal });
          check();
          return { menu, runtime: { version: '1.0.0', route: 'scripted' } };
        },
        prepare({ menu, selection }) {
          const sessionConfiguration = buildControlConfiguration(menu, selection);
          return { catalog: menu, sessionConfiguration, interactionMode: 'default', fields: selection };
        },
        instance: {
          ...native,
          adapter: {
            ...native.adapter,
            async createSession(input) {
              const execution = current();
              const field = input.configuration.kind === 'selected' && input.configuration.selections[0];
              assert.ok(field && field.key === 'model' && field.value.fieldKind === 'single_select');
              execution.observer.sent('model', 'createSession.model', field.value.optionId);
              const session = await native.adapter.createSession(input);
              execution.observer.bind({ sessionId: session.binding.conversationId });
              // Read back the fake's recorded session independently of the caller's selection.
              const saved = fake.snapshot().sessionConfigurations[input.sessionId];
              const value = saved?.kind === 'selected' && saved.selections[0]?.value;
              assert.ok(value && value.fieldKind === 'single_select');
              if (!hooks.omitReport) execution.observer.reported('model', 'session.model', value.optionId);
              return {
                ...session,
                startTurn(turn) {
                  hooks.beforeWrite?.();
                  execution.reserveSend();
                  counts.writes += 1;
                  hooks.afterWrite?.();
                  const started = session.startTurn(turn);
                  execution.observer.bind({ turnId: started.turnId });
                  return {
                    ...started,
                    outputs: {
                      [Symbol.asyncIterator]() {
                        counts.readers += 1;
                        return started.outputs[Symbol.asyncIterator]();
                      },
                    },
                  };
                },
              };
            },
          },
        },
      };
    },
  });
  return { fake, controlled, counts, hooks };
}
