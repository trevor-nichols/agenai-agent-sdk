// ------------------------------------------------------------------------------------------------
//                accountQuotaGuard.ts - The account quota port behind the instance's one credential guard (D32)
// ------------------------------------------------------------------------------------------------

import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import { guardAccountQuotaSnapshot } from './credentialFields.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { openCodeCallerStream, openCodeCallerWait } from './joinedCalls.js';

/** Every snapshot the port returns, whole, with the instance's credentials replaced in its text, as every other port's returns are. */
export function guardOpenCodeAccountQuota(port: AgentAccountQuotaPort, credentials: OpenCodeCredentialGuard): AgentAccountQuotaPort {
  if (port.kind === 'unsupported') return port;
  const query = 'query' in port ? port.query : undefined;
  const observe = 'observe' in port ? port.observe : undefined;
  const guarded = {
    ...(query ? { query: async (input: Parameters<typeof query>[0]) => {
      input.signal.throwIfAborted();
      const work = async () => {
        const snapshot = await query(input);
        await credentials.refreshed();
        return guardAccountQuotaSnapshot(credentials, snapshot);
      };
      return openCodeCallerWait(work(), input.signal);
    } } : {}),
    ...(observe ? { observe: (input: Parameters<typeof observe>[0]) => {
      const stopped = new AbortController();
      const source = (async function* () {
        for await (const snapshot of observe({ ...input, signal: AbortSignal.any([input.signal, stopped.signal]) })) {
          await credentials.refreshed();
          yield guardAccountQuotaSnapshot(credentials, snapshot);
        }
      })();
      return openCodeCallerStream(source, input.signal, () => undefined, { onWithdraw: () => stopped.abort() });
    } } : {}),
  };
  return Object.freeze({ kind: port.kind, ...guarded }) as AgentAccountQuotaPort;
}
