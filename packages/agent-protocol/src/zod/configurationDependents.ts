// ------------------------------------------------------------------------------------------------
//                configurationDependents.ts - Dependent option catalog refinement - Dependencies: Zod 4
// ------------------------------------------------------------------------------------------------

import type { z } from 'zod/v4';

import { compareStringsByUnicodeCodePoint } from '../foundation/ordering.js';
import {
  AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationField,
} from '../configuration/types.js';

type IssuePath = readonly (string | number)[];

// ------------------------------------------------------------------------------------------------
//                Catalog-Wide Dependent Option Invariants
// ------------------------------------------------------------------------------------------------

export function addDependentOptionIssues(
  catalog: AgentConfigurationCatalog,
  context: z.RefinementCtx,
): void {
  const addIssue = (path: IssuePath, message: string) =>
    context.addIssue({ code: 'custom', path: [...path], message });
  const fieldsByKey = new Map<string, AgentConfigurationField>();
  const controllingKeys = new Set<string>();
  for (const field of catalog.fields) {
    if (!fieldsByKey.has(field.key)) fieldsByKey.set(field.key, field);
    if (
      field.fieldKind === 'single_select'
      && field.options.some((option) => (option.dependentOptions?.length ?? 0) > 0)
    ) {
      controllingKeys.add(field.key);
    }
  }

  const controllerByTarget = new Map<string, string>();
  let descriptorCount = 0;
  catalog.fields.forEach((field, fieldIndex) => {
    if (field.fieldKind !== 'single_select') return;
    field.options.forEach((option, optionIndex) => {
      const entries = option.dependentOptions ?? [];
      const fieldKeys = new Set<string>();
      entries.forEach((entry, entryIndex) => {
        const entryPath = [
          'fields', fieldIndex, 'options', optionIndex, 'dependentOptions', entryIndex,
        ];
        if (fieldKeys.has(entry.fieldKey)) {
          addIssue(
            [...entryPath, 'fieldKey'],
            'Dependent option field keys must be unique within an option.',
          );
        }
        if (
          entryIndex > 0
          && compareStringsByUnicodeCodePoint(
            entries[entryIndex - 1]!.fieldKey,
            entry.fieldKey,
          ) >= 0
        ) {
          addIssue(
            [...entryPath, 'fieldKey'],
            'Dependent options must be ordered by fieldKey.',
          );
        }
        fieldKeys.add(entry.fieldKey);

        const referenceIssue = dependentReferenceIssue(
          field.key,
          fieldsByKey.get(entry.fieldKey),
          controllingKeys,
        );
        if (referenceIssue !== undefined) {
          addIssue([...entryPath, 'fieldKey'], referenceIssue);
        } else {
          const controllingKey = controllerByTarget.get(entry.fieldKey);
          if (controllingKey === undefined) {
            controllerByTarget.set(entry.fieldKey, field.key);
          } else if (controllingKey !== field.key) {
            addIssue(
              [...entryPath, 'fieldKey'],
              'A dependent field must have one controlling field.',
            );
          }
        }

        addEntryOptionIssues(entry, entryPath, addIssue);
        const previousCount = descriptorCount;
        descriptorCount += entry.options.length;
        if (
          previousCount <= AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH
          && descriptorCount > AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH
        ) {
          addIssue(
            [...entryPath, 'options'],
            `Configuration catalogs cannot carry more than ${AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH} dependent options.`,
          );
        }
      });
    });
  });
}

// ------------------------------------------------------------------------------------------------
//                Entry Checks
// ------------------------------------------------------------------------------------------------

function dependentReferenceIssue(
  owningKey: string,
  target: AgentConfigurationField | undefined,
  controllingKeys: ReadonlySet<string>,
): string | undefined {
  if (target === undefined) {
    return 'Dependent options must target a field of the catalog.';
  }
  if (target.key === owningKey) {
    return 'Dependent options cannot target their own field.';
  }
  if (target.fieldKind !== 'single_select') {
    return 'Dependent options must target a single-select field.';
  }
  if (controllingKeys.has(target.key)) {
    return 'Dependent options cannot target a field that declares dependent options.';
  }
  return undefined;
}

function addEntryOptionIssues(
  entry: AgentConfigurationDependentOptions,
  entryPath: IssuePath,
  addIssue: (path: IssuePath, message: string) => void,
): void {
  const optionIds = new Set<string>();
  entry.options.forEach((option, optionIndex) => {
    const optionPath = [...entryPath, 'options', optionIndex, 'optionId'];
    if (optionIds.has(option.optionId)) {
      addIssue(optionPath, 'Dependent option IDs must be unique within an entry.');
    }
    if (
      optionIndex > 0
      && compareStringsByUnicodeCodePoint(
        entry.options[optionIndex - 1]!.optionId,
        option.optionId,
      ) >= 0
    ) {
      addIssue(optionPath, 'Dependent options must use canonical optionId order.');
    }
    optionIds.add(option.optionId);
  });
  if (
    entry.defaultOptionId !== undefined
    && !optionIds.has(entry.defaultOptionId)
  ) {
    addIssue(
      [...entryPath, 'defaultOptionId'],
      'Dependent default option must be one of the entry options.',
    );
  }
}
