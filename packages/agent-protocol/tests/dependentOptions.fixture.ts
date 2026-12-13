// ------------------------------------------------------------------------------------------------
//                dependentOptions.fixture.ts - Catalogs whose model options carry their efforts
// ------------------------------------------------------------------------------------------------

import { compareStringsByUnicodeCodePoint } from '../src/public/index.js';

const option = (optionId: string, label = optionId) => ({ optionId, label });
const harnessDefault = option('harness-default', 'Harness default');
const lunaEfforts = ['harness-default', 'high', 'low', 'medium'] as const;
const solEfforts = [...lunaEfforts, 'ultra'] as const;

function efforts(optionIds: readonly string[]) {
  return optionIds.map((optionId) =>
    optionId === harnessDefault.optionId
      ? harnessDefault
      : { ...option(optionId), description: `Reasons at ${optionId} effort.` });
}

export const catalogRevision = 7;
export const fieldRevisions = {
  context_turns: 1,
  effort: 3,
  instructions: 1,
  model: 2,
  reasoning_effort: 3,
  sandbox: 1,
} as const;

/**
 * Luna lacks `ultra` and Sol offers it. Terra and the harness-default model carry no entry, so
 * their efforts are unknown. The effort field's flat options default to Luna's, the current model.
 */
export function dependentCatalog(input: Readonly<{
  effortKey?: 'effort' | 'reasoning_effort';
  model?: string;
  effort?: string;
  flatEfforts?: readonly string[];
}> = {}) {
  const effortKey = input.effortKey ?? 'reasoning_effort';
  const fieldBase = {
    scope: 'session',
    applicationTiming: 'next_session',
    mutable: true,
  } as const;
  const fields = [
    {
      ...fieldBase,
      key: 'context_turns',
      revision: fieldRevisions.context_turns,
      label: 'Context turns',
      fieldKind: 'bounded_integer',
      currentValue: 4,
      minimum: 1,
      maximum: 10,
    },
    {
      ...fieldBase,
      key: 'instructions',
      revision: fieldRevisions.instructions,
      label: 'Instructions',
      fieldKind: 'bounded_text',
      currentValue: 'Be brief.',
      maxLength: 20,
      multiline: false,
    },
    {
      ...fieldBase,
      key: 'model',
      revision: fieldRevisions.model,
      label: 'Model',
      fieldKind: 'single_select',
      currentValue: input.model ?? 'luna',
      options: [
        harnessDefault,
        {
          ...option('luna', 'Luna'),
          dependentOptions: [
            { fieldKey: effortKey, defaultOptionId: 'medium', options: efforts(lunaEfforts) },
          ],
        },
        {
          ...option('sol', 'Sol'),
          dependentOptions: [
            { fieldKey: effortKey, defaultOptionId: 'low', options: efforts(solEfforts) },
          ],
        },
        option('terra', 'Terra'),
      ],
    },
    {
      ...fieldBase,
      key: effortKey,
      revision: fieldRevisions[effortKey],
      label: 'Reasoning effort',
      fieldKind: 'single_select',
      currentValue: input.effort ?? harnessDefault.optionId,
      options: efforts(input.flatEfforts ?? lunaEfforts),
    },
    {
      ...fieldBase,
      key: 'sandbox',
      revision: fieldRevisions.sandbox,
      label: 'Sandbox',
      mutable: false,
      fieldKind: 'single_select',
      currentValue: 'read-only',
      options: [option('read-only', 'Read only'), option('workspace-write', 'Workspace write')],
    },
  ];
  return {
    revision: catalogRevision,
    fields: fields.sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key)),
  };
}

/** The same catalog as a consumer of the earlier V14 shape sees it. */
export function withoutDependentOptions<T extends ReturnType<typeof dependentCatalog>>(catalog: T): T {
  return {
    ...catalog,
    fields: catalog.fields.map((field) => 'options' in field
      ? {
          ...field,
          options: field.options.map((option) => {
            const descriptor = { ...option };
            delete (descriptor as { dependentOptions?: unknown }).dependentOptions;
            return descriptor;
          }),
        }
      : field),
  };
}
