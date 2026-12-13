// ------------------------------------------------------------------------------------------------
//                transport.ts - Native Grok environment requests over the session ACP transport
// ------------------------------------------------------------------------------------------------

import type { AcpClient } from '@agen-ai/acp-transport';
import type { GrokBuildEnvironmentTransport } from './read.js';

/** Native identifiers are fixed by the materialized session, never by a catalog caller. */
export function createGrokBuildEnvironmentTransport(input: {
  readonly client: Pick<AcpClient, 'request'>;
  /** Discovery reads without a session: only the workspace skill list is available then. */
  readonly sessionId: string | null;
  readonly workspaceRoot: string;
  readonly assertCurrent: () => void;
}): GrokBuildEnvironmentTransport {
  if (input.sessionId !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(input.sessionId)) {
    throw new Error('grok_build_environment_session_invalid');
  }

  function request(method: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    input.assertCurrent();
    return (async () => {
      // Keep the native deadline referenced through physical settlement, even
      // after the observation owner is disposed and clears its own timer.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new Error('grok_build_environment_request_deadline')), 30_000);
      try {
        const result = await input.client.request(method, params, {
          signal: deadline.signal, timeoutMs: 30_000,
          onBeforeWrite() {
            signal.throwIfAborted();
            input.assertCurrent();
          },
        });
        signal.throwIfAborted();
        input.assertCurrent();
        return result;
      } finally { clearTimeout(timer); }
    })();
  }

  function assertSession(sessionId: string) {
    if (input.sessionId === null) throw new Error('grok_build_environment_session_required');
    if (sessionId !== input.sessionId) throw new Error('grok_build_environment_session_mismatch');
  }

  return Object.freeze<GrokBuildEnvironmentTransport>({
    listSkills({ cwd, signal }) {
      if (cwd !== input.workspaceRoot) throw new Error('grok_build_environment_cwd_mismatch');
      return request('_x.ai/skills/list', { cwd }, signal);
    },
    listPlugins({ sessionId, signal }) {
      assertSession(sessionId);
      return request('_x.ai/plugins/list', { sessionId }, signal);
    },
    listMcpServers({ sessionId, signal }) {
      assertSession(sessionId);
      return request('_x.ai/mcp/list', { sessionId }, signal);
    },
  });
}
