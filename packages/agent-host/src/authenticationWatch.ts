// ------------------------------------------------------------------------------------------------
//                authenticationWatch.ts - Ordered authentication state subscriptions - Dependencies: host types
// ------------------------------------------------------------------------------------------------

import type { AgentHostAuthenticationState } from "./types.js";

export interface AgentHostAuthenticationWatcher {
  readonly push: (state: AgentHostAuthenticationState) => void;
  readonly close: () => void;
}

/** Yields the current state and then every published state in order, until the signal aborts or the host closes it. */
export async function* watchAgentHostAuthentication(
  signal: AbortSignal | undefined,
  current: () => AgentHostAuthenticationState,
  watchers: Set<AgentHostAuthenticationWatcher>,
): AsyncGenerator<AgentHostAuthenticationState, void, void> {
  if (signal?.aborted) return;
  const queue: AgentHostAuthenticationState[] = [current()];
  let closed = false;
  let wake: () => void = () => {};
  const watcher: AgentHostAuthenticationWatcher = {
    push: (state) => { queue.push(state); wake(); },
    close: () => { closed = true; wake(); },
  };
  const stop = () => watcher.close();
  watchers.add(watcher);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      while (queue.length > 0) yield queue.shift()!;
      if (closed) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    watchers.delete(watcher);
    signal?.removeEventListener("abort", stop);
  }
}
