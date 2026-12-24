// ------------------------------------------------------------------------------------------------
//                authenticationWatch.ts - Ordered authentication state subscriptions - Dependencies: host types
// ------------------------------------------------------------------------------------------------

import type { AgentHostAuthenticationState } from "./types.js";

export interface AgentHostAuthenticationWatcher {
  readonly push: (state: AgentHostAuthenticationState) => void;
  readonly close: () => void;
}

/** Recheck at delivery and input admission even if the provider has not sent terminal progress. */
export function hideExpiredInteraction(state: AgentHostAuthenticationState): AgentHostAuthenticationState {
  return state.interaction && state.expiresAt && Date.parse(state.expiresAt) <= Date.now()
    ? Object.freeze({ ...state, interaction: null }) : state;
}

/** Yields the current state and subsequent phases in order, until the signal aborts or the host closes it. */
export async function* watchAgentHostAuthentication(
  signal: AbortSignal | undefined,
  current: () => AgentHostAuthenticationState,
  watchers: Set<AgentHostAuthenticationWatcher>,
): AsyncGenerator<AgentHostAuthenticationState, void, void> {
  if (signal?.aborted) return;
  const queue: AgentHostAuthenticationState[] = [current()];
  // A slow observer may retain the phase history but only the current, unexpired challenge.
  const clearPrompt = (next?: AgentHostAuthenticationState) => {
    const last = queue.at(-1);
    if (!last?.interaction) return;
    // Fold withdrawal into an undelivered prompt, preserving the phase once in the queue.
    if (next?.flowId === last.flowId && next.phase === last.phase && next.interaction === null && next.expiresAt === null) {
      queue.pop();
    } else {
      queue[queue.length - 1] = Object.freeze({ ...last, interaction: null });
    }
  };
  let closed = false;
  let wake: () => void = () => {};
  const watcher: AgentHostAuthenticationWatcher = {
    push: (state) => { clearPrompt(state); queue.push(state); wake(); },
    close: () => { clearPrompt(); closed = true; wake(); },
  };
  const stop = () => {
    watchers.delete(watcher);
    queue.length = 0;
    watcher.close();
  };
  watchers.add(watcher);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      while (queue.length > 0) yield hideExpiredInteraction(queue.shift()!);
      if (closed) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    watchers.delete(watcher);
    signal?.removeEventListener("abort", stop);
  }
}
