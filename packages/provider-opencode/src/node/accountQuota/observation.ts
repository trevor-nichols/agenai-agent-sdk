// ------------------------------------------------------------------------------------------------
//                observation.ts - Which account quota an OpenCode instance reads, and with which credential (D29)
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { createAccountQuotaObservation } from '@agen-ai/provider-kit/node';

import type { OpenCodeFailureReporter } from '../diagnostics.js';
import { openCodeGoKey } from '../environmentVariables.js';
import type { ParsedOpenCodeConfiguration } from '../instanceConfiguration.js';
import { openCodeNativeShapeDiagnostics } from '../nativeShapeDiagnostics.js';
import type { OpenCodeProviderOptions } from '../options.js';
import type { OpenCodeServerConnection } from '../serverConnection.js';
import { untilOpenCodeStartAborted } from '../serverHandshake.js';
import { createOpenCodeConsoleQuotaNormalizer, readOpenCodeConsoleQuota, type OpenCodeQuotaCredentials } from './console.js';
import { createOpenCodeGoUsageUpstream, readOpenCodeAccountQuota } from './control.js';
import { createOpenCodeAccountQuotaNormalizer } from './normalizer.js';

const digest = (text: string) => ({ device: 0, inode: 0, contentDigest: createHash('sha256').update(text).digest('hex') });

/** Named so the declaration names the kit by package, not by a source-tree path. */
export type OpenCodeAccountQuota = Readonly<{ signInChanged: () => void; observation: ReturnType<typeof createAccountQuotaObservation> }>;

/**
 * A spawned instance given `OPENCODE_API_KEY` reads OpenCode Go's usage with that key. Every other instance
 * asks its own OpenCode for the limits of the Console workspace it is signed in to, where that OpenCode publishes them.
 * `signInChanged` starts a new reading source after the provider's own login or sign-out.
 */
export function createOpenCodeAccountQuota(input: Readonly<{
  configuration: ParsedOpenCodeConfiguration;
  options: OpenCodeProviderOptions;
  connection: OpenCodeServerConnection;
  directory: () => Promise<string>;
  credentials: OpenCodeQuotaCredentials;
  failures: OpenCodeFailureReporter;
}>): OpenCodeAccountQuota {
  const { configuration, options } = input;
  const key = configuration.server.kind === 'spawn' ? openCodeGoKey(configuration.environment) : undefined;
  const clock = options.now ? { now: options.now } : {};
  if (key !== undefined) {
    return Object.freeze({ signInChanged: () => undefined, observation: createAccountQuotaObservation({
      connection: { kind: 'credential_bound', readCredentialAuthority: () => digest(key),
        async readNative(signal) {
          const answer = await readOpenCodeAccountQuota({ key, ...(options.fetch ? { upstream: createOpenCodeGoUsageUpstream(options.fetch) } : {}) }, signal);
          if (answer.kind === 'value') openCodeNativeShapeDiagnostics(input.failures).goUsage(answer.value);
          return answer;
        } },
      createNormalizer: createOpenCodeAccountQuotaNormalizer,
      applyObservation: () => ({ snapshot: null, refreshRequired: false }),
      ...clock,
    }) });
  }
  let signIns = 0;
  let reads = 0;
  return Object.freeze({
    signInChanged() { signIns += 1; },
    observation: createAccountQuotaObservation({
      connection: { kind: 'credential_bound', readCredentialAuthority: () => digest(`${input.connection.authStore}\0${signIns}`),
        async readNative(signal) {
          reads += 1;
          const server = await input.connection.launcher(await input.directory(), `quota:${reads}`)({ onEvent: () => undefined, signal });
          try {
            // Like a catalog probe: what it publishes waits for the credentials its server names; the caller's abort ends that wait.
            await untilOpenCodeStartAborted(server.learned, [signal]);
            return await readOpenCodeConsoleQuota(server.client, signal);
          } finally {
            await server.stop().catch(() => undefined);
          }
        } },
      createNormalizer: createOpenCodeConsoleQuotaNormalizer(input.credentials),
      applyObservation: () => ({ snapshot: null, refreshRequired: false }),
      ...clock,
    }),
  });
}
