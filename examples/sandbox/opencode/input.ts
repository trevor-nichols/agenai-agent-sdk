// ------------------------------------------------------------------------------------------------
//                input.ts - Capture explicit OpenCode provider key and integration settings
// ------------------------------------------------------------------------------------------------

import { captureSandboxApiKey, captureSandboxRecipeFields, captureSandboxCredentialPreparation } from '../credentials/index.js';
import type { SandboxOpenCodeSelection } from './types.js';

export function captureOpenCodeRequest(input: unknown) {
  try {
    return captureSandboxRecipeFields(input, ['credential', 'guestExecutable', 'task'], ['selection', 'preparation', 'signal']);
  } catch {
    throw new TypeError('Supply only supported OpenCode task options and an explicit provider API key.');
  }
}

export function captureOpenCodeConfiguration(fields: Record<string, unknown>) {
  const key = captureSandboxApiKey(fields.credential);
  const selected = captureSandboxRecipeFields(fields.selection, ['provider', 'model', 'httpsDestinations']);
  if (typeof selected.provider !== 'string' || !/^[a-z][a-z0-9._-]{0,127}$/u.test(selected.provider)
    || typeof selected.model !== 'string' || !selected.model.startsWith(`${selected.provider}/`)
    || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{1,255}$/u.test(selected.model)
    || selected.model.length === selected.provider.length + 1) invalid();
  const selection: SandboxOpenCodeSelection = Object.freeze({ provider: selected.provider, model: selected.model,
    httpsDestinations: captureOrigins(selected.httpsDestinations) });
  const preparation = captureSandboxCredentialPreparation(fields.preparation);
  const signal = fields.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid();
  return { key, selection, preparation, signal };
}

function captureOrigins(input: unknown): readonly string[] {
  try {
    if (!Array.isArray(input) || input.length < 1 || input.length > 128) invalid();
    const origins: string[] = [];
    for (let index = 0; index < input.length; index++) {
      const field = Object.getOwnPropertyDescriptor(input, String(index));
      if (!field || !('value' in field) || typeof field.value !== 'string' || field.value.length > 512) invalid();
      const url = new URL(field.value);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') invalid();
      origins.push(url.origin);
    }
    return Object.freeze([...new Set(origins)]);
  } catch { invalid(); }
}
function invalid(): never { throw new TypeError('Select one OpenCode provider/model and bounded native key import preparation.'); }
