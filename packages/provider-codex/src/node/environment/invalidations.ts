// ------------------------------------------------------------------------------------------------
//                invalidations.ts - Bounded Codex environment notification subscription
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage } from "../protocol.js";

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type CodexEnvironmentInvalidationMethod =
  | "skills/changed"
  | "app/list/updated"
  | "mcpServer/startupStatus/updated";

const INVALIDATION_METHODS: ReadonlySet<string> = new Set<CodexEnvironmentInvalidationMethod>(
  ["skills/changed", "app/list/updated", "mcpServer/startupStatus/updated"],
);

export interface CodexEnvironmentInvalidationSubscription
  extends AsyncIterable<CodexEnvironmentInvalidationMethod> {
  readonly close: () => void;
}

export interface CodexEnvironmentInvalidationSubscriptionInput {
  readonly signal?: AbortSignal;
}

export interface EnvironmentInvalidationSubscriptionState {
  readonly enqueue: (event: CodexEnvironmentInvalidationMethod) => void;
  readonly iterable: CodexEnvironmentInvalidationSubscription;
  readonly close: () => void;
}

export const CODEX_ENVIRONMENT_INVALIDATION_MAX_SUBSCRIBERS = 8;
export const CODEX_ENVIRONMENT_INVALIDATION_MAX_PENDING_KINDS = 2;

// ------------------------------------------------------------------------------------------------
//                Subscription Owner
// ------------------------------------------------------------------------------------------------

export function createCodexEnvironmentInvalidationSubscription(
  signal: AbortSignal | undefined,
  onClose: () => void,
): EnvironmentInvalidationSubscriptionState {
  const pending = new Map<
    CodexEnvironmentInvalidationMethod,
    CodexEnvironmentInvalidationMethod
  >();
  let closed = false;
  let waiting:
    | ((result: IteratorResult<CodexEnvironmentInvalidationMethod>) => void)
    | null = null;
  let reading = false;

  const removeAbortListener = (): void => {
    signal?.removeEventListener("abort", close);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    removeAbortListener();
    pending.clear();
    const resolve = waiting;
    waiting = null;
    resolve?.({ done: true, value: undefined });
    onClose();
  };

  const next = async (): Promise<IteratorResult<CodexEnvironmentInvalidationMethod>> => {
    if (reading) {
      throw new TypeError(
        "Concurrent Codex environment invalidation reads are not supported.",
      );
    }
    if (closed || signal?.aborted) {
      close();
      return { done: true, value: undefined };
    }
    const first = pending.entries().next();
    if (!first.done) {
      pending.delete(first.value[0]);
      return { done: false, value: first.value[1] };
    }

    reading = true;
    try {
      return await new Promise<IteratorResult<CodexEnvironmentInvalidationMethod>>(
        (resolve) => {
          waiting = resolve;
        },
      );
    } finally {
      reading = false;
    }
  };

  const iterator: AsyncIterator<CodexEnvironmentInvalidationMethod> = {
    next,
    async return(): Promise<IteratorResult<CodexEnvironmentInvalidationMethod>> {
      close();
      return { done: true, value: undefined };
    },
  };

  const iterable: CodexEnvironmentInvalidationSubscription = {
    [Symbol.asyncIterator](): AsyncIterator<CodexEnvironmentInvalidationMethod> {
      return iterator;
    },
    close,
  };

  const enqueue = (event: CodexEnvironmentInvalidationMethod): void => {
    if (closed) return;
    const resolve = waiting;
    if (resolve) {
      waiting = null;
      resolve({ done: false, value: event });
      return;
    }
    if (pending.has(event)) {
      pending.set(event, event);
      return;
    }
    if (pending.size >= CODEX_ENVIRONMENT_INVALIDATION_MAX_PENDING_KINDS) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(event, event);
  };

  if (signal?.aborted) close();
  else signal?.addEventListener("abort", close, { once: true });
  return { enqueue, iterable, close };
}

export function codexEnvironmentInvalidationMethod(
  message: CodexAppServerInboundMessage,
): CodexEnvironmentInvalidationMethod | undefined {
  if ("id" in message) return undefined;
  return INVALIDATION_METHODS.has(message.method)
    ? message.method as CodexEnvironmentInvalidationMethod
    : undefined;
}
