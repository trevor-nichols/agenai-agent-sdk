import { captureSandboxRecipeFields, parseSandboxCliExecutable } from './input.js';

export function captureSandboxCredentialPreparation(input: unknown) {
  const fields = captureSandboxRecipeFields(input, ['bootstrapExecutable', 'preparationTimeoutMs']);
  if (typeof fields.preparationTimeoutMs !== 'number' || !Number.isInteger(fields.preparationTimeoutMs)
    || fields.preparationTimeoutMs < 1 || fields.preparationTimeoutMs > 60_000) invalid();
  return Object.freeze({ bootstrapExecutable: parseSandboxCliExecutable(fields.bootstrapExecutable), preparationTimeoutMs: fields.preparationTimeoutMs });
}

function invalid(): never { throw new TypeError('Invalid sandbox API key preparation settings.'); }
