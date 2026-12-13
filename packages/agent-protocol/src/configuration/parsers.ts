// ------------------------------------------------------------------------------------------------
//                parsers.ts - Safe configuration parsers - Dependencies: configuration schemas
// ------------------------------------------------------------------------------------------------

import {
  AgentProtocolValidationError,
  type AgentProtocolParseResult,
  type ValidationIssue,
} from '../foundation/index.js';
import { parseWithSchema, safeParseWithSchema } from '../internal/parsers.js';
import type { AgentSessionConfiguration } from '../sessions/types.js';
import {
  AgentConfigurationCatalogSchema,
  AgentConfigurationSelectionInputSchema,
} from '../zod/configuration.js';
import { AgentSessionConfigurationSchema } from '../zod/sessions.js';
import {
  controllingFieldsByKey,
  dependentOptionsFor,
  offersOption,
} from './dependentOptions.js';
import type {
  AgentConfigurationCatalog,
  AgentConfigurationField,
  AgentConfigurationSelectionInput,
  AgentConfigurationValue,
} from './types.js';

export function parseAgentConfigurationCatalog(
  input: unknown,
): AgentConfigurationCatalog {
  return parseWithSchema(AgentConfigurationCatalogSchema, input);
}

export function safeParseAgentConfigurationCatalog(
  input: unknown,
): AgentProtocolParseResult<AgentConfigurationCatalog> {
  return safeParseWithSchema(AgentConfigurationCatalogSchema, input);
}

export function parseAgentConfigurationSelectionInput(
  input: unknown,
): AgentConfigurationSelectionInput {
  return parseWithSchema(AgentConfigurationSelectionInputSchema, input);
}

export function safeParseAgentConfigurationSelectionInput(
  input: unknown,
): AgentProtocolParseResult<AgentConfigurationSelectionInput> {
  return safeParseWithSchema(AgentConfigurationSelectionInputSchema, input);
}

// ------------------------------------------------------------------------------------------------
//                Shared Value Checks
// ------------------------------------------------------------------------------------------------

type IssuePath = readonly (string | number)[];

const OFFERED_OPTION_MESSAGE = 'Configuration selection must reference an offered option.';
const DEPENDENT_OPTION_MESSAGE =
  'Configuration selection must reference an option its controlling option offers.';

function issue(
  path: IssuePath,
  message: string,
): ValidationIssue {
  return { code: 'custom', path, message };
}

function boundsIssue(
  field: AgentConfigurationField,
  value: AgentConfigurationValue,
  valuePath: IssuePath,
): ValidationIssue | undefined {
  if (
    field.fieldKind === 'bounded_integer'
    && value.fieldKind === 'bounded_integer'
    && (value.value < field.minimum || value.value > field.maximum)
  ) {
    return issue(
      [...valuePath, 'value'],
      'Configuration integer is outside the field bounds.',
    );
  }
  if (
    field.fieldKind === 'bounded_text'
    && value.fieldKind === 'bounded_text'
    && value.value.length > field.maxLength
  ) {
    return issue(
      [...valuePath, 'value'],
      'Configuration text exceeds the field maximum length.',
    );
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------
//                Mid-Session Selection
// ------------------------------------------------------------------------------------------------

export function safeParseAgentConfigurationSelectionFor(
  catalogInput: unknown,
  selectionInput: unknown,
): AgentProtocolParseResult<AgentConfigurationSelectionInput> {
  const catalog = safeParseAgentConfigurationCatalog(catalogInput);
  if (!catalog.success) return catalog;
  const selection = safeParseAgentConfigurationSelectionInput(selectionInput);
  if (!selection.success) return selection;
  const issues: ValidationIssue[] = [];

  if (selection.data.expectedCatalogRevision !== catalog.data.revision) {
    issues.push(issue(
      ['expectedCatalogRevision'],
      'Configuration selection must target the current catalog revision.',
    ));
  }
  const field = catalog.data.fields.find(
    (candidate) => candidate.key === selection.data.key,
  );
  if (field === undefined) {
    issues.push(issue(
      ['key'],
      'Configuration selection must target an offered field.',
    ));
    return { success: false, issues };
  }
  if (selection.data.expectedFieldRevision !== field.revision) {
    issues.push(issue(
      ['expectedFieldRevision'],
      'Configuration selection must target the current field revision.',
    ));
  }
  if (!field.mutable) {
    issues.push(issue(['key'], 'Configuration field is not mutable.'));
  }
  if (selection.data.value.fieldKind !== field.fieldKind) {
    issues.push(issue(
      ['value', 'fieldKind'],
      'Configuration value kind must match the selected field.',
    ));
    return { success: false, issues };
  }
  const value = selection.data.value;
  if (field.fieldKind === 'single_select' && value.fieldKind === 'single_select') {
    if (!offersOption(field.options, value.optionId)) {
      issues.push(issue(['value', 'optionId'], OFFERED_OPTION_MESSAGE));
    } else if (value.optionId !== field.currentValue) {
      const controller = controllingFieldsByKey(catalog.data).get(field.key);
      const entry = controller
        && dependentOptionsFor(controller, controller.currentValue, field.key);
      if (entry && !offersOption(entry.options, value.optionId)) {
        issues.push(issue(['value', 'optionId'], DEPENDENT_OPTION_MESSAGE));
      }
    }
  }
  const bounds = boundsIssue(field, value, ['value']);
  if (bounds !== undefined) issues.push(bounds);
  return issues.length === 0
    ? selection
    : { success: false, issues };
}

export function parseAgentConfigurationSelectionFor(
  catalogInput: unknown,
  selectionInput: unknown,
): AgentConfigurationSelectionInput {
  const parsed = safeParseAgentConfigurationSelectionFor(
    catalogInput,
    selectionInput,
  );
  if (parsed.success) return parsed.data;
  throw new AgentProtocolValidationError(parsed.issues);
}

// ------------------------------------------------------------------------------------------------
//                Session Opening Configuration
// ------------------------------------------------------------------------------------------------

export function safeParseAgentSessionConfigurationFor(
  catalogInput: unknown,
  configurationInput: unknown,
): AgentProtocolParseResult<AgentSessionConfiguration> {
  const catalog = safeParseAgentConfigurationCatalog(catalogInput);
  if (!catalog.success) return catalog;
  const configuration = safeParseWithSchema(
    AgentSessionConfigurationSchema,
    configurationInput,
  );
  if (!configuration.success) return configuration;
  if (configuration.data.kind === 'managed') {
    return catalog.data.fields.length === 0
      ? configuration
      : {
          success: false,
          issues: [issue(
            ['kind'],
            'Managed session configuration requires a catalog without fields.',
          )],
        };
  }

  const issues: ValidationIssue[] = [];
  if (configuration.data.catalogRevision !== catalog.data.revision) {
    issues.push(issue(
      ['catalogRevision'],
      'Session configuration must target the current catalog revision.',
    ));
  }
  const fields = new Map(catalog.data.fields.map((field) => [field.key, field]));
  const controllers = controllingFieldsByKey(catalog.data);
  const chosen = new Map(configuration.data.selections.map(
    (selection) => [selection.key, selection.value],
  ));
  configuration.data.selections.forEach((selection, selectionIndex) => {
    const path = ['selections', selectionIndex];
    const field = fields.get(selection.key);
    if (field === undefined) {
      issues.push(issue(
        [...path, 'key'],
        'Session configuration must select an offered field.',
      ));
      return;
    }
    if (selection.fieldRevision !== field.revision) {
      issues.push(issue(
        [...path, 'fieldRevision'],
        'Session configuration must target the current field revision.',
      ));
    }
    const { value } = selection;
    const valuePath = [...path, 'value'];
    if (value.fieldKind !== field.fieldKind) {
      issues.push(issue(
        [...valuePath, 'fieldKind'],
        'Configuration value kind must match the selected field.',
      ));
      return;
    }
    const selected = value.fieldKind === 'single_select' ? value.optionId : value.value;
    if (!field.mutable && selected !== field.currentValue) {
      issues.push(issue(
        [...valuePath, value.fieldKind === 'single_select' ? 'optionId' : 'value'],
        'Session configuration must keep an immutable field at its current value.',
      ));
      return;
    }
    if (field.fieldKind === 'single_select' && value.fieldKind === 'single_select') {
      const controller = controllers.get(field.key);
      const controllingValue = controller && chosen.get(controller.key);
      const controllingOptionId = controllingValue === undefined
        ? controller?.currentValue
        : controllingValue.fieldKind === 'single_select'
          ? controllingValue.optionId
          : undefined;
      const entry = controller && controllingOptionId !== undefined
        ? dependentOptionsFor(controller, controllingOptionId, field.key)
        : undefined;
      if (!offersOption(entry?.options ?? field.options, value.optionId)) {
        issues.push(issue(
          [...valuePath, 'optionId'],
          entry ? DEPENDENT_OPTION_MESSAGE : OFFERED_OPTION_MESSAGE,
        ));
      }
    }
    const bounds = boundsIssue(field, value, valuePath);
    if (bounds !== undefined) issues.push(bounds);
  });
  return issues.length === 0
    ? configuration
    : { success: false, issues };
}

export function parseAgentSessionConfigurationFor(
  catalogInput: unknown,
  configurationInput: unknown,
): AgentSessionConfiguration {
  const parsed = safeParseAgentSessionConfigurationFor(
    catalogInput,
    configurationInput,
  );
  if (parsed.success) return parsed.data;
  throw new AgentProtocolValidationError(parsed.issues);
}
