import { beforeCodexStderr } from '../credentialStderr.js';
import type { CodexDisplay } from '../displayText.js';
import { CODEX_LOCAL_REQUIREMENTS_UNREAD, codexManagedBrowserHeaders, readCodexLocalRequirements } from '../managedRequirements.js';
import { createCodexAppServerProcessTransport } from '../processTransport.js';
import type { CodexAppServerTransport } from '../transport.js';
import type { CodexAppServerProcessTransportOptions } from './contracts.js';

/** Ambient masking reads local policy before launch so even an early refusal has a fallback. */
export async function prepareCodexManagedProcessTransport(
  options: Omit<CodexAppServerProcessTransportOptions, 'awaitOwnConfiguration'>,
  display: CodexDisplay | undefined,
  signal?: AbortSignal,
): Promise<() => CodexAppServerTransport> {
  signal?.throwIfAborted();
  const credentials = display?.credentials;
  if (credentials?.discovery === 'declared-only') {
    // Keep the startup hold through Codex's own configuration and requirements RPCs.
    return () => {
      signal?.throwIfAborted();
      return createCodexAppServerProcessTransport({ ...options, awaitOwnConfiguration: true });
    };
  }
  const read = new AbortController();
  const timer = setTimeout(() => read.abort(), options.learningTimeoutMs ?? 10_000);
  const local = await readCodexLocalRequirements(signal ? AbortSignal.any([signal, read.signal]) : read.signal)
    .catch((error: unknown) => {
      signal?.throwIfAborted();
      if (!read.signal.aborted) throw error;
      return CODEX_LOCAL_REQUIREMENTS_UNREAD;
    })
    .finally(() => clearTimeout(timer));
  signal?.throwIfAborted();

  let learnedBrowser = false;
  const learnBrowser = (requirements: Readonly<Record<string, unknown>>) => {
    if (learnedBrowser) return;
    learnedBrowser = true;
    credentials?.learnRedacted(codexManagedBrowserHeaders(local, requirements));
  };
  const learnFallback = () => learnBrowser({});
  let pending: Promise<void> | undefined;
  const readRequirements = async (read: () => Promise<void>) => {
    pending = read();
    try {
      await pending;
    } finally {
      pending = undefined;
    }
  };
  const { stderr, onFailure } = options;
  return () => {
    signal?.throwIfAborted();
    credentials?.learnRedacted(local.entries);
    try {
      const transport = createCodexAppServerProcessTransport({ ...options, awaitOwnConfiguration: () => pending,
        ...(stderr === undefined ? {} : { stderr: beforeCodexStderr(stderr, learnFallback) }),
        ...(onFailure === undefined ? {} : { onFailure: (failure) => { learnFallback(); onFailure(failure); } }),
      });
      return {
        ...transport,
        configuration: { ...transport.configuration!, managedPolicy: { local, readRequirements, learnBrowser, learnFallback } },
      };
    } catch (error) {
      learnFallback();
      throw error;
    }
  };
}
