// ------------------------------------------------------------------------------------------------
//                index.ts - Owner-initiated Codex qualification through one native reservation
// ------------------------------------------------------------------------------------------------

import { CodexGuestError, runCodexGuest } from '@agen-ai/provider-codex/node';
import type { CodexGuestOptions } from '@agen-ai/provider-codex/node';
import { DockerAccountError } from '@agen-ai/sandbox-docker/node';
import type { DockerAccountPurpose, DockerAccountStore } from '@agen-ai/sandbox-docker/node';
import { sandboxNativeEgress } from '../credentials/egress.js';
import { accountRequest, endpoints } from './linux.js';

export { openAccounts } from './linux.js';
export type { LinuxAccountFixture } from './linux.js';

export const scope = Object.freeze({ provider: 'codex', method: 'chatgptDeviceCode' } as const);

/** Storage and installed-binary checks still run for this candidate. Never infer support from a local session. */
export function qualificationRoute(provider: string, method: string) {
  if (provider === scope.provider && method === scope.method) return { kind: 'candidate', scope } as const;
  switch (provider) {
    case 'codex': return { kind: 'unsupported', reason: 'requires_native_device_login' } as const;
    case 'claude-code': return { kind: 'unsupported', reason: 'account_identity_unverified' } as const;
    case 'grok-build': return { kind: 'unsupported', reason: 'account_storage_unverified' } as const;
    case 'cursor': return { kind: 'unsupported', reason: 'cli_and_sdk_stores_differ' } as const;
    case 'opencode': return { kind: 'unsupported', reason: 'credential_and_history_store_shared' } as const;
    default: return { kind: 'unsupported', reason: 'unknown_provider' } as const;
  }
}

type Failure = CodexGuestError['code'] | DockerAccountError['code'];
type Outcome = Readonly<{ kind: 'completed' }> | Readonly<{ kind: 'failed'; reason: Failure }>;

interface Operation {
  readonly purpose: DockerAccountPurpose;
  readonly onChallenge?: CodexGuestOptions['onChallenge'];
  readonly signal?: AbortSignal;
}

// A native account/read can succeed despite a failed refresh. An unchanged file gives no
// evidence of persistence. Observe metadata only in the dedicated, otherwise idle verify guest.
const verifyReplacement = [
  'before=$(/usr/bin/stat -c %i /account/auth.json)',
  '/usr/local/bin/node /opt/agenai/codex/entry.js verify',
  'after=$(/usr/bin/stat -c %i /account/auth.json)',
  'test "$before" != "$after"',
].join('\n');

export async function qualifyCodexAccount(store: DockerAccountStore, reference: string, options: Operation): Promise<Outcome> {
  const { purpose, signal, onChallenge } = options;
  const login = purpose === 'login';
  if (login !== (typeof onChallenge === 'function')) return { kind: 'failed', reason: 'unavailable' };
  if (signal?.aborted) return { kind: 'failed', reason: 'cancelled' };
  let failure: Failure | undefined;
  try {
    await store.withLease(reference, purpose, accountRequest(login), async ({ sandbox, verifyIdentity }) => {
      const network = sandbox.effective.network;
      if (network.kind !== 'restricted_https' || network.destinations.length !== endpoints.length) {
        throw new DockerAccountError('unavailable');
      }
      const env = sandboxNativeEgress(sandbox, endpoints.map((host) => `https://${host}`));
      const reservation = sandbox.reserveProcess({
        ...(purpose === 'verify'
          ? { executable: '/bin/sh', args: ['-eu', '-c', verifyReplacement] }
          : { executable: '/usr/local/bin/node', args: ['/opt/agenai/codex/entry.js', purpose] }),
        env, cwd: sandbox.workspace,
      });
      const streams = await reservation.start(signal ? { signal } : {});
      try {
        await runCodexGuest({
          purpose, streams, verifyIdentity, stop: () => reservation.stop(),
          ...(signal ? { signal } : {}), ...(onChallenge ? { onChallenge } : {}),
        });
      } catch (error) {
        if (error instanceof CodexGuestError) failure = error.code;
        throw error;
      }
    });
    return { kind: 'completed' };
  } catch (error) {
    const reason = error instanceof DockerAccountError ? error.code : 'unavailable';
    if (reason !== 'unavailable') return { kind: 'failed', reason };
    return { kind: 'failed', reason: failure ?? (signal?.aborted ? 'cancelled' : 'unavailable') };
  }
}
