// ------------------------------------------------------------------------------------------------
//                index.ts - Reserve a Codex CLI process with an explicit API key
// ------------------------------------------------------------------------------------------------

import type { Sandbox } from '@agen-ai/sandbox';
import {
  captureSandboxApiKey, captureSandboxRecipeFields, parseSandboxCliExecutable,
  sandboxNativeEgress, throwIfSandboxReservationCancelled,
} from '../credentials/index.js';
import { codexPreflight, codexProcess } from './recipe.js';
import type { SandboxCodexLaunch, SandboxCodexRequest } from './types.js';

function captureRequest(input: unknown) {
  try {
    const fields = captureSandboxRecipeFields(input, ['guestExecutable', 'credential'], ['signal']);
    return { executable: fields.guestExecutable, signal: fields.signal, apiKey: captureSandboxApiKey(fields.credential) };
  } catch {
    throw new TypeError('Supply only an explicit Codex api_key. For ChatGPT device sign-in, use the separate native-auth example.');
  }
}

/** The borrowed sandbox must already contain the caller-verified exact native image and configuration. */
export async function reserveSandboxCodex(sandbox: Sandbox, input: SandboxCodexRequest): Promise<SandboxCodexLaunch> {
  const { executable, signal, apiKey } = captureRequest(input);
  const guestExecutable = parseSandboxCliExecutable(executable);
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Supply a valid Codex abort signal.');
  const preflight = codexPreflight();
  const egress = sandboxNativeEgress(sandbox, preflight.httpsDestinations);
  throwIfSandboxReservationCancelled(signal);
  const reservation = sandbox.reserveProcess(codexProcess(guestExecutable, sandbox.workspace, apiKey, egress));
  return Object.freeze({ reservation, preflight });
}

export type { SandboxCodexCredential, SandboxCodexLaunch, SandboxCodexPreflight, SandboxCodexRequest } from './types.js';
