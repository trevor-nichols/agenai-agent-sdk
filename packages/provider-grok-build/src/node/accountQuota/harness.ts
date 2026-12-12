// ------------------------------------------------------------------------------------------------
//                harness.ts - Grok's native account quota, with its own credential authority
// ------------------------------------------------------------------------------------------------

import { AcpRemoteError, AcpRequestError } from '@agen-ai/acp-transport';
import { ProviderStartupCleanupError } from '@agen-ai/provider-kit';
import type { AccountQuotaNativeRead } from '@agen-ai/provider-kit/node';
import { GrokBuildAuthenticationProbeError } from '../acpLifecycle.js';
import { openGrokBuildConnection } from '../connection.js';
import type { GrokBuildNativeRuntimeOptions } from '../nativeContracts.js';

export const GROK_BUILD_BILLING_METHOD = '_x.ai/billing';

export async function readGrokBuildHarnessAccountQuota(
  native: GrokBuildNativeRuntimeOptions,
  cwd: string,
  signal: AbortSignal,
): Promise<AccountQuotaNativeRead> {
  let control;
  try {
    control = await openGrokBuildConnection(native, cwd, signal, 'if_available');
    if (control.attestation.authentication?.method !== 'harness_login') {
      return { kind: 'status', state: 'authentication_required' };
    }
    const result = await control.client.request(GROK_BUILD_BILLING_METHOD, {}, {
      signal, timeoutMs: native.limits?.requestTimeoutMs,
    });
    return { kind: 'value', value: result };
  } catch (error) {
    if (error instanceof AcpRequestError && error.reasonCode === 'acp_request_deadline_exceeded') {
      void control?.reportFailure('grok_build_billing_timeout');
    }
    if ((error instanceof GrokBuildAuthenticationProbeError && error.status === 'rejected')
      || (error instanceof AcpRemoteError && error.code === -32000)) {
      return { kind: 'status', state: 'authentication_required' };
    }
    if (!(error instanceof AcpRemoteError && error.code === -32601)) throw error;
    return { kind: 'status', state: 'temporarily_unavailable' };
  } finally {
    if (control) {
      const dispose = control.dispose;
      try { await dispose(); } catch (error) { throw new ProviderStartupCleanupError([error], dispose); }
    }
  }
}
