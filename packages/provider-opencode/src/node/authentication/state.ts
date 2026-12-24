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
import type { OpenCodeAccountIdentity } from './connections.js';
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
  checkedAt: string, selected?: OpenCodeAccountIdentity): AgentAuthenticationState {
  if (credentials !== 'harness-login') return createAgentAuthenticationState({ status: 'authenticated', method: 'api_key', checkedAt });
  if (view === undefined) return createAgentAuthenticationState({ status: 'unknown', checkedAt });
  const integrationId = selected?.integrationId ?? view.modelIntegrationId;
  const route = integrationId ? view.usableByIntegration.get(integrationId) : undefined;
  if (route === 'ambiguous' || (integrationId && view.integrations.filter((id) => id === integrationId).length > 1)
    || (selected && (route?.credentialId !== selected.credentialId || route.method !== selected.method))) {
    return createAgentAuthenticationState({ status: 'unknown', checkedAt });
  }
  if (route?.type === 'environment') return createAgentAuthenticationState({ status: 'authenticated', method: 'api_key', checkedAt });
  if (route) {
    return openCodeBuilt({ status: 'authenticated', method: 'harness_login', checkedAt, accountLabel: route.label ?? route.integrationId },
      createAgentAuthenticationState);
  }
  if (selected || !view.modelProvider) return createAgentAuthenticationState({ status: 'unknown', checkedAt });
  if (view.modelProvider.active) return createAgentAuthenticationState({ status: 'authenticated', method: 'harness_login', checkedAt });
  return createAgentAuthenticationState({ status: 'unauthenticated', checkedAt });
}

export function createOpenCodeAuthenticationStatePort(input: {
  readonly credentials: OpenCodeCredentials;
  /** The instance's credential values, replaced in labels OpenCode reports. */
  readonly guard: OpenCodeCredentialGuard;
  readonly cache: OpenCodeAuthenticationViewCache;
  readonly selected: () => OpenCodeAccountIdentity | undefined;
  readonly now: () => Date;
}): AgentInstanceAuthenticationStatePort {
  const read = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const cached = input.cache.current();
    if (input.credentials === 'harness-login' && (!cached || input.now().getTime() - cached.checkedAt > FRESH_MS)) {
      await input.cache.refresh(signal).catch(() => undefined);
      signal?.throwIfAborted();
    }
    const current = input.cache.current();
    const now = input.now();
    const fresh = current && now.getTime() - current.checkedAt <= FRESH_MS ? current.view : undefined;
    const state = openCodeAuthenticationState(input.credentials, fresh, now.toISOString(), input.selected());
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
