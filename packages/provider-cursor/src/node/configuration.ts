// ------------------------------------------------------------------------------------------------
//                configuration.ts - Native model catalog and session selections
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH, AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH,
  compareStringsByUnicodeCodePoint, parseAgentConfigurationCatalog,
  type AgentConfigurationSelectOption, type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { attachDependentOptions, awaitSignal, createProviderSelectField } from '@agen-ai/provider-kit';
import { CURSOR_CONFIGURATION_FIELDS as fields, CURSOR_DEFAULT_OPTION as defaultId } from '../index.js';
import type { CursorAuthentication } from './authentication.js';
import type { CursorDisplay } from './display.js';
import { CursorFailure, cursorError, record, string, type CursorNative } from './native.js';
import { credentialOptions, cursorModel, type CursorCredentialRoute, type CursorSdkModule } from './options.js';
import { cursorParameterRelation, findCursorModel as findModel, readCursorParameters, type CursorRowParameter } from './parameterMenus.js';

export type CursorSelections = ReadonlyMap<string, string>;
const empty: CursorSelections = new Map();
export const cursorModelRequired = () => cursorError('cursor_model_required', 'Choose a model from the Cursor catalog before opening a session.', 'invalid_request');
const base = { revision: 1, scope: 'session', applicationTiming: 'immediate', mutable: true } as const;
const cursorDefault = { optionId: defaultId, label: 'Cursor default' } as const;
type OptionDraft = { first: AgentConfigurationSelectOption; read(): AgentConfigurationSelectOption };

export function readSelections(configuration: AgentSessionConfiguration): CursorSelections {
  const selections = new Map<string, string>();
  if (configuration.kind === 'selected') {
    for (const { key, value } of configuration.selections) {
      if (value.fieldKind !== 'single_select' || (key !== fields.model && key !== fields.autoReview && !key.startsWith(fields.parameterPrefix))) {
        throw new CursorFailure(cursorError('cursor_configuration_invalid', 'The Cursor configuration selection is invalid.', 'invalid_request'));
      }
      if (key === fields.autoReview && ![defaultId, 'enabled', 'disabled'].includes(value.optionId)) {
        throw new CursorFailure(cursorError('cursor_configuration_invalid', 'The Cursor Auto-review selection is invalid.', 'invalid_request'));
      }
      selections.set(key, value.optionId);
    }
  }
  return selections;
}

interface CursorModelSource {
  readonly sdk?: CursorSdkModule | undefined;
  readonly auth: CursorAuthentication;
  readonly route: CursorCredentialRoute;
  readonly native: CursorNative;
}

function requestModels({ sdk, auth, route, native }: CursorModelSource, scope: AbortSignal, cursorTeamId?: number, check?: () => void) {
  scope.throwIfAborted();
  auth.assertRoute();
  if (!sdk) throw new CursorFailure(cursorError('cursor_sdk_not_installed', 'The Cursor SDK is unavailable.'));
  const options = { ...credentialOptions(route), ...(cursorTeamId === undefined ? {} : { teamId: cursorTeamId }) };
  check?.();
  return native.call('model catalog', () => sdk.Cursor.models.list(options), scope);
}

/** The controlled snapshot has its own deadline and needs the original rows before any legacy projection. */
export function loadCursorModels(input: CursorModelSource, signal?: AbortSignal, cursorTeamId?: number, check?: () => void) {
  return input.auth.withReadSignal(signal, async (scope) => {
    const operation = requestModels(input, scope, cursorTeamId, check);
    return awaitSignal({ operation, signal: scope });
  });
}

export function createCursorConfiguration(input: CursorModelSource & { display: CursorDisplay }) {
  const { display } = input;
  function option(optionId: string, name?: unknown, description?: unknown): OptionDraft {
    const label = display.memo('configuration.label', name);
    const detail = display.memo('configuration.description', description);
    const read = (): AgentConfigurationSelectOption => {
      const text = label?.read({ limit: AGENT_CONFIGURATION_LABEL_MAX_LENGTH, trim: true }) || 'Cursor option';
      const shown = detail?.read({ limit: AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, trim: true });
      return { optionId, label: text, ...(shown ? { description: shown } : {}) };
    };
    return { first: read(), read };
  }

  function withCurrent(options: readonly OptionDraft[], current?: string) {
    return current && !options.some(({ first }) => first.optionId === current) ? [...options, option(current)] : options;
  }

  function loadModels(signal?: AbortSignal) {
    return input.auth.withReadSignal(signal, async (scope) => {
      const operation = requestModels(input, scope);
      const source = await awaitSignal({ operation, signal: scope });
      return Array.isArray(source) ? source.map(record) : [];
    });
  }

  function projectModels(models: readonly Readonly<Record<string, unknown>>[]) {
    return [...new Map(models.flatMap((model) => {
      const id = string(model.id);
      return id ? [[id, option(id, model.displayName, model.description)] as const] : [];
    })).values()].sort((a, b) => compareStringsByUnicodeCodePoint(a.first.optionId, b.first.optionId));
  }

  async function listConfiguration(signal?: AbortSignal, selections?: CursorSelections) {
    const models = await loadModels(signal);
    const rows = new Map(models.map((row) => [row, readCursorParameters(row)]));
    const modelOptions = projectModels(models);
    const modelId = cursorModel(selections ?? empty).id;
    const model = findModel(models, modelId);
    const auto = findModel(models, 'auto');
    const chosen = modelId === 'auto' || (auto !== undefined && model === auto) ? undefined : string(model?.id) ?? modelId;
    const modelChoices = withCurrent(modelOptions.filter(({ first }) => first.optionId !== auto?.id), chosen);
    const modelSelect = (options: readonly AgentConfigurationSelectOption[]) => createProviderSelectField({ ...base, key: fields.model,
      label: 'Model', harnessDefault: { optionId: defaultId, label: auto ? 'Cursor default' : 'Choose a model',
        ...(auto ? { effectiveLabel: 'Auto' } : {}) },
      options, ...(chosen ? { currentValue: chosen } : {}),
    });
    // A model the protocol rejects is refused before any parameter label reaches the display policy.
    modelSelect(modelChoices.map(({ first }) => first));
    // The host validates all opening selections against one catalog. Parameter
    // fields share their native IDs, so offer the union and validate the pair.
    // Values are labelled here, after the model labels, in the order the fields have always formatted them.
    const byKey = new Map<string, { label: () => string; options: OptionDraft[] }>();
    const labelled = new Map<CursorRowParameter, readonly AgentConfigurationSelectOption[]>();
    for (const [entry, { parameters }] of rows) {
      for (const parameter of parameters) {
        const key = `${fields.parameterPrefix}${parameter.id}`;
        const listed = parameter.values.map(({ value, displayName }) =>
          option(value, typeof displayName === 'string' && /\S/u.test(displayName) ? displayName : value));
        labelled.set(parameter, listed.map(({ first }) => first));
        const options = !selections || entry === model ? listed : [];
        const existing = byKey.get(key);
        if (existing) existing.options.push(...options);
        else {
          const memo = display.memo('configuration.parameterLabel', parameter.displayName);
          const label = () => memo?.read({ limit: 200, trim: true }) || 'Model parameter';
          label();
          byKey.set(key, { label, options: [...options] });
        }
      }
    }
    const parameterChoices = [...byKey].map(([key, { label, options }]) => {
      const currentValue = selections?.get(key);
      return { key, label, currentValue, options: withCurrent(options, currentValue) };
    });
    // Recheck flat text after the last policy call, which may have learned a credential.
    const modelField = modelSelect(modelChoices.map(({ read }) => read()));
    const parameters = parameterChoices.map(({ key, label, currentValue, options }) => createProviderSelectField({
      ...base, key, label: label(), harnessDefault: cursorDefault, options: options.map(({ read }) => read()),
      ...(currentValue === undefined ? {} : { currentValue }),
    })).slice(0, 98);
    const review = selections?.get(fields.autoReview);
    const catalog = parseAgentConfigurationCatalog({
      revision: 1,
      fields: [
        modelField,
        createProviderSelectField({ ...base, key: fields.autoReview, label: 'Auto-review',
          harnessDefault: cursorDefault,
          options: [{ optionId: 'enabled', label: 'Enabled' }, { optionId: 'disabled', label: 'Disabled' }],
          ...(review === undefined ? {} : { currentValue: review }),
        }),
        ...parameters,
      ].sort((a, b) => compareStringsByUnicodeCodePoint(a.key, b.key)),
    });
    return attachDependentOptions(catalog, [cursorParameterRelation({ models, rows, modelField, sentinel: cursorDefault,
      parameterIds: parameters.map(({ key }) => key.slice(fields.parameterPrefix.length)),
      labelled: (parameter) => labelled.get(parameter) ?? [],
      holdsCredential: (text) => display.unchangedNativeValue(text) === undefined })]);
  }

  async function validateSelection(selections: CursorSelections, signal?: AbortSignal) {
    const selection = cursorModel(selections);
    if (selection.id !== 'auto' && !selection.params?.length) return;
    const models = await loadModels(signal);
    const model = findModel(models, selection.id);
    if (selection.id === 'auto' && !model) throw new CursorFailure(cursorModelRequired());
    const parameters = Array.isArray(model?.parameters) ? model.parameters.map(record) : [];
    for (const parameter of selection.params ?? []) {
      const options = parameters.find(({ id }) => id === parameter.id)?.values;
      if (!Array.isArray(options) || !options.some((option) => record(option).value === parameter.value)) {
        throw new CursorFailure(cursorError('cursor_model_parameter_unavailable', 'The chosen parameter is unavailable for this Cursor model.', 'invalid_request'));
      }
    }
  }

  return { listConfiguration, validateSelection, async modelsRequiringSelection(signal?: AbortSignal) {
    const models = await loadModels(signal);
    if (findModel(models, 'auto')) return undefined;
    return projectModels(models).map(({ first }) => first);
  } };
}

export type CursorConfiguration = ReturnType<typeof createCursorConfiguration>['listConfiguration'];
