// ------------------------------------------------------------------------------------------------
//                state.ts - Whether OpenCode can authenticate, read from OpenCode's own connections (D32)
// ------------------------------------------------------------------------------------------------

import {
  createAgentAuthenticationState,
  type AgentAuthenticationState,
  type AgentInstanceAuthenticationStatePort,
} from '@agen-ai/agent-runtime';

import type { OpenCodeCredentials } from '../../options.js';
import { guardTextFields } from '../credentialFields.js';
import { openCodeBuilt } from '../fittedPositions.js';
import type { OpenCodeCredentialGuard } from '../credentials.js';
import { openCodeCallerWait } from '../joinedCalls.js';
import type { OpenCodeAuthenticationView } from './view.js';

const FRESH_MS = 60_000;

export interface OpenCodeAuthenticationViewCache {
  readonly current: () => Readonly<{ view: OpenCodeAuthenticationView; checkedAt: number }> | undefined;
  /** One probe of OpenCode's connections now; never waits on a login attempt. */
  readonly refresh: (signal?: AbortSignal) => Promise<void>;
}

/**
 * A saved account or external login is OpenCode's own login; an environment connection is an API key; with neither,
 * OpenCode still authenticates by its own configuration when it lists the instance's model provider as active.
 */
export function openCodeAuthenticationState(credentials: OpenCodeCredentials, view: OpenCodeAuthenticationView | undefined,
  checkedAt: string): AgentAuthenticationState {
  if (credentials !== 'harness-login') return createAgentAuthenticationState({ status: 'authenticated', method: 'api_key', checkedAt });
  if (view === undefined) return createAgentAuthenticationState({ status: 'unknown', checkedAt });
  const usable = view.connections.filter((connection) => !connection.needsAuth);
  const account = usable.find((connection) => connection.type !== 'environment');
  if (account) {
    return openCodeBuilt({ status: 'authenticated', method: 'harness_login', checkedAt, accountLabel: account.label ?? account.integrationId },
      createAgentAuthenticationState);
  }
  if (usable.length > 0) return createAgentAuthenticationState({ status: 'authenticated', method: 'api_key', checkedAt });
  if (view.modelProvider?.active) return createAgentAuthenticationState({ status: 'authenticated', method: 'harness_login', checkedAt });
  return createAgentAuthenticationState({ status: 'unauthenticated', checkedAt });
}

export function createOpenCodeAuthenticationStatePort(input: {
  readonly credentials: OpenCodeCredentials;
  /** The instance's credential values, replaced in labels OpenCode reports. */
  readonly guard: OpenCodeCredentialGuard;
  readonly cache: OpenCodeAuthenticationViewCache;
  readonly now: () => Date;
}): AgentInstanceAuthenticationStatePort {
  const read = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const cached = input.cache.current();
    if (input.credentials === 'harness-login' && (!cached || input.now().getTime() - cached.checkedAt > FRESH_MS)) {
      await input.cache.refresh(signal).catch(() => undefined);
      signal?.throwIfAborted();
    }
    const state = openCodeAuthenticationState(input.credentials, input.cache.current()?.view, input.now().toISOString());
    await input.guard.refreshed();
    const guarded = guardTextFields(input.guard, state, ['accountLabel', 'planLabel']);
    return guarded === state ? state : createAgentAuthenticationState(guarded);
  };
  return Object.freeze({
    read(options: Readonly<{ signal?: AbortSignal }> = {}) {
      return openCodeCallerWait(read(options.signal), options.signal);
    },
  });
}
