// ------------------------------------------------------------------------------------------------
//                state.ts - The login state reported by the installed Grok CLI
// ------------------------------------------------------------------------------------------------

import { createAbortScope } from '@agen-ai/provider-kit';

import { startAuthenticationCommand, type GrokBuildAuthenticationOptions } from './command.js';
import { createLineReader } from './output.js';

export const GROK_BUILD_AUTHENTICATION_PROBE_MS = 5_000;
export const GROK_BUILD_ACCOUNT_LABEL = 'Grok account';
export type GrokBuildAccount =
  | Readonly<{ status: 'signed_in'; identity?: string }>
  | Readonly<{ status: 'signed_out' | 'unknown' }>;

async function readModels(
  options: GrokBuildAuthenticationOptions,
  signal: AbortSignal,
): Promise<GrokBuildAccount> {
  let account: GrokBuildAccount = { status: 'unknown' };
  const stdout = createLineReader((line) => {
    if (/^you are logged in\b/iu.test(line)) {
      const identity = /^you are logged in (?:as|with) (.+?)\.?$/iu.exec(line)?.[1];
      account = { status: 'signed_in', ...(identity ? { identity } : {}) };
    } else if (/^(?:you are )?(?:not authenticated|not logged in)\b/iu.test(line)) {
      account = { status: 'signed_out' };
    }
  });
  let command;
  try {
    command = startAuthenticationCommand(options, ['models'], signal, {
      stdout: stdout.write,
      finish: stdout.finish,
    });
  } catch {
    return { status: 'unknown' };
  }
  const result = await command.finished;
  return !result.stopped && result.exit?.code === 0 ? account : { status: 'unknown' };
}

/** A signed-out line can precede a refresh in Grok, so confirm it with a separate native read. */
export async function probeGrokBuildAccount(
  options: GrokBuildAuthenticationOptions,
  ownerSignal?: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<GrokBuildAccount> {
  const scope = createAbortScope({
    ...(ownerSignal === undefined ? {} : { ownerSignal }),
    ...(callerSignal === undefined ? {} : { callerSignal }),
    deadline: new Date(Date.now() + GROK_BUILD_AUTHENTICATION_PROBE_MS),
  });
  try {
    const account = await readModels(options, scope.signal);
    return account.status === 'signed_out' ? await readModels(options, scope.signal) : account;
  } finally {
    scope.dispose();
  }
}

