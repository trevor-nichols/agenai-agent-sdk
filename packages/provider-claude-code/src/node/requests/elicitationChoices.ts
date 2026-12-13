// ------------------------------------------------------------------------------------------------
//                elicitationChoices.ts - Native MCP selections fitted to Agent Protocol fields
// ------------------------------------------------------------------------------------------------

import { AGENT_ELICITATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { nativeArray, nativeRecord, nativeString, nativeStrings, type NativeRecord } from '../sdk/contracts.js';
import { claudeCodeChoiceValues, claudeCodeJoinedParts, type ClaudeCodeFieldPart, type ClaudeCodeRequestDisplay } from './contracts.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

export interface ClaudeCodeMcpChoice {
  readonly native: string;
  readonly value: string;
  readonly label: ClaudeCodeFitted;
  /** Claude's title for the choice, when it gave one; otherwise the label is the native value, byte for byte (a structural value). */
  readonly title?: string;
}

/** Both the legacy enum and titled const forms keep the order of the native schema. */
export function claudeCodeMcpChoices(schema: NativeRecord, path: string, display: ClaudeCodeRequestDisplay) {
  const titled = (list: unknown) => nativeArray(list).map(nativeRecord)
    .flatMap((entry) => (typeof entry.const === 'string' ? [{ native: entry.const, title: nativeString(entry.title) }] : []));
  const items = nativeRecord(schema.items);
  const multi = schema.type === 'array';
  const entries = multi
    ? Array.isArray(items.anyOf) ? titled(items.anyOf) : nativeStrings(items.enum).map((native) => ({ native, title: undefined }))
    : Array.isArray(schema.oneOf) ? titled(schema.oneOf)
      : nativeArray(schema.enum).flatMap((native, index) => (typeof native === 'string'
        ? [{ native, title: nativeString(nativeArray(schema.enumNames)[index]) }] : []));
  const values = claudeCodeChoiceValues(entries.map((entry) => entry.native), true);
  const choices: ClaudeCodeMcpChoice[] = entries.map((entry, index) => {
    return {
      native: entry.native, value: values[index]!, ...(entry.title === undefined ? {} : { title: entry.title }),
      label: (entry.title === undefined ? display.structural(entry.native, { maximum: 200, field: `${path}.options[].label` })
        : display.text(entry.title, 'elicitation.option', `${path}.options[].label`)) || claudeCodeProviderFitted(`Option ${index + 1}`),
    };
  });
  return { multi, choices };
}

/** A short position can address any choice even when its native value or label exceeds the text bound; each hidden choice's label is a part of its own. */
export function claudeCodeMcpOtherInstructions(choices: readonly ClaudeCodeMcpChoice[], multi: boolean, allowEmpty: boolean): readonly ClaudeCodeFieldPart[] {
  const limit = AGENT_ELICITATION_OPTIONS_MAX_LENGTH;
  if (choices.length <= limit) return allowEmpty ? ['For an empty selection, enter [] in Other.'] : [];
  const instruction = multi
    ? 'In Other, enter a JSON array of exact values or 1-based option numbers, in selection order. Use Other alone to specify the whole selection.'
    : 'In Other, enter the exact choice value or a JSON array containing its 1-based option number.';
  const more = choices.slice(limit).map((choice, index): readonly ClaudeCodeFieldPart[] => [`${limit + index + 1}: `,
    choice.title === undefined ? { structural: choice.native } : { raw: choice.title, role: 'elicitation.option', shown: choice.label }]);
  return [`${instruction}\nMore choices: `, ...claudeCodeJoinedParts(more, ', ')];
}

function otherEntries(other: string): readonly unknown[] {
  try {
    const parsed: unknown = JSON.parse(other);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // The original single-choice text form remains valid.
  }
  return [other];
}

export function claudeCodeMcpOtherChoices(choices: readonly ClaudeCodeMcpChoice[], other: string | undefined): readonly string[] | undefined {
  const values: string[] = [];
  for (const entry of other === undefined ? [] : otherEntries(other)) {
    const picked = typeof entry === 'number' && Number.isSafeInteger(entry) ? choices[entry - 1]
      : typeof entry === 'string' ? choices.find((choice) => choice.native === entry) ?? choices.find((choice) => choice.label.text === entry) : undefined;
    if (!picked) return undefined;
    values.push(picked.native);
  }
  return values;
}
