// ------------------------------------------------------------------------------------------------
//                preferences.ts - Closed Codex preference mappings and eligibility checks
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import {
  codexConfigPreferences as keys, unverifiedCodexPreferences, type CodexControlMenu,
  type CodexControlObserver, type CodexControlSelection,
} from '../../controlTypes.js';

const preferences = Object.keys(keys) as (keyof typeof keys)[];

export function validateCodexPreferences(menu: CodexControlMenu, selection: CodexControlSelection): void {
  // The picker lacks summary and verbosity support bits. Registry flags alone cannot prove mode-specific tools.
  for (const field of unverifiedCodexPreferences) {
    if (Object.hasOwn(selection, field)) throw new ControlError('unsupported', 'prepare', field);
  }
  if (selection.webSearch !== undefined && !menu.webSearchModes.includes(selection.webSearch)) {
    throw new ControlError('denied', 'prepare', 'webSearch');
  }
  if (selection.imageGeneration !== undefined && !menu.features.imageGeneration?.includes(selection.imageGeneration)) {
    throw new ControlError('unsupported', 'prepare', 'imageGeneration');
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
