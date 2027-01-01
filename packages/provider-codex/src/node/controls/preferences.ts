// ------------------------------------------------------------------------------------------------
//                preferences.ts - Closed Codex preference mappings and eligibility checks
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import {
  codexConfigPreferences as keys, type CodexControlMenu,
  type CodexControlObserver, type CodexControlSelection,
} from '../../controlTypes.js';

const preferences = Object.keys(keys) as (keyof typeof keys)[];

export function validateCodexPreferences(menu: CodexControlMenu, selection: CodexControlSelection): void {
  const model = menu.models.find(row => row.model === selection.model)?.preferences;
  const mode = menu.tools?.[selection.collaboration ?? 'default'];
  if (selection.summary !== undefined && !model?.summary.includes(selection.summary)) {
    throw new ControlError('unsupported', 'prepare', 'summary');
  }
  if (selection.verbosity !== undefined && !model?.verbosity.includes(selection.verbosity)) {
    throw new ControlError('unsupported', 'prepare', 'verbosity');
  }
  for (const field of ['shellTool', 'viewImage', 'imageGeneration'] as const) {
    const value = selection[field];
    if (value !== undefined && (!model?.[field].includes(value) || !menu.features[field]?.includes(value))) {
      throw new ControlError('unsupported', 'prepare', field);
    }
  }
  for (const field of ['updatePlan', 'requestUserInput'] as const) {
    const value = selection[field];
    if (value !== undefined && !mode?.[field].includes(value)) throw new ControlError('unsupported', 'prepare', field);
  }
  if (selection.webSearch !== undefined && !menu.webSearchModes.includes(selection.webSearch)) {
    throw new ControlError('denied', 'prepare', 'webSearch');
  }
}

/** Only the validated selection reaches the writer. No caller-owned config tree is ever forwarded. */
export function codexPreferenceConfig(selection: CodexControlSelection): Readonly<Record<string, string | boolean>> | undefined {
  const config: Record<string, string | boolean> = {};
  for (const field of preferences) {
    const value = selection[field];
    if (value !== undefined) config[keys[field]] = value;
  }
  return Object.keys(config).length ? Object.freeze(config) : undefined;
}

export function observeCodexPreferences(selection: CodexControlSelection, observer: CodexControlObserver): void {
  for (const field of preferences) {
    const value = selection[field];
    if (value !== undefined) observer.sent(field, `thread/start.config.${keys[field]}`, value);
  }
}
