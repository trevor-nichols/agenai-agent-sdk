// ------------------------------------------------------------------------------------------------
//                openCodeDriver.ts - The provider's drivers as test code creates them, the installed OpenCode gated (item 12)
// ------------------------------------------------------------------------------------------------

import type { AgentProviderDriver } from '@agen-ai/agent-runtime';

import { createOpenCodeDriver } from '../../src/node/driver.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import type { OpenCodeIngressLimits } from '../../src/node/ingressQueue.js';
import { assertOpenCodeGuarded } from './openCodeGuard.js';

/**
 * `createOpenCodeDriver` for test code: an instance that spawns OpenCode with no `binaryPath` named (none, or a blank
 * one, in its definition or the driver's options) runs the provider's own lookup, the first `opencode` on its `PATH`,
 * with the environment it inherits, so only a process under the home guard may materialize one.
 */
export function openCodeTestDriver(options: OpenCodeProviderOptions = {}, ingressLimits?: OpenCodeIngressLimits): AgentProviderDriver {
  const driver = createOpenCodeDriver(options, ingressLimits);
  return Object.freeze({
    ...driver,
    materialize(definition: Parameters<AgentProviderDriver['materialize']>[0]) {
      const configuration = { ...options, ...(definition.driverConfiguration as Readonly<Record<string, unknown>> | undefined) };
      const binary = typeof configuration.binaryPath === 'string' ? configuration.binaryPath.trim() : '';
      if ((configuration.server as { kind?: unknown } | undefined)?.kind !== 'attach' && binary === '') {
        assertOpenCodeGuarded('A driver spawning OpenCode with no binaryPath (the provider\'s lookup of the first opencode on PATH)');
      }
      return driver.materialize(definition);
    },
  });
}
