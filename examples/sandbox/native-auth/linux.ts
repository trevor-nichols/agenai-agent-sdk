// ------------------------------------------------------------------------------------------------
//                linux.ts - Fixed account smoke-test policy on the caller's local Engine
// ------------------------------------------------------------------------------------------------

import { parseSandboxRequest, SANDBOX_DEFAULT_STREAM_LIMITS, SANDBOX_DEFAULT_TRANSFER_BUFFERS } from '@agen-ai/sandbox';
import { createDockerAccountStore, createDockerLinuxRouteAuthority } from '@agen-ai/sandbox-docker/node';

export const endpoints = Object.freeze(['auth.openai.com', 'chatgpt.com']);

export interface LinuxAccountFixture {
  readonly directory: string;
  readonly spillDirectory: string;
  readonly imageDigest: string;
  readonly owner: string;
  readonly trustBoundary: string;
  readonly ipExecutable: { readonly path: string; readonly sha256: string };
  readonly helperDigest: string;
}

/** The caller controls this machine, Engine, private directories and stable route configuration. */
export function openAccounts(config: LinuxAccountFixture) {
  const routeAuthority = createDockerLinuxRouteAuthority({
    kind: 'local_linux_same_host', stability: 'caller_owned_quiescence', ipExecutable: config.ipExecutable,
    pollIntervalMs: 250, commandTimeoutMs: 2000, maxOutputBytes: 1024 * 1024,
  });
  const budget = { resources: { cpus: 0.5, memoryBytes: 128 * 1024 ** 2, pids: 48 }, temporaryBytes: 8 * 1024 ** 2 };
  return createDockerAccountStore({
    directory: config.directory, owner: config.owner, trustBoundary: config.trustBoundary,
    backend: {
      endpoint: 'unix:///var/run/docker.sock', profile: 'linux-x64', namespace: 'native-auth',
      spillDirectory: config.spillDirectory, imageDigest: config.imageDigest, user: { uid: 1000, gid: 1000 },
      egress: {
        imageDigest: config.helperDigest, protocol: 'agenai.sandbox.egress-connect.v1',
        user: { uid: 65534, gid: 65534 }, routeAuthority,
        broker: budget, relay: { ...budget, resources: { ...budget.resources } },
        control: { heartbeatMs: 250, leaseTimeoutMs: 5000 },
      },
    },
  });
}

export function accountRequest(login: boolean) {
  return parseSandboxRequest({ policy: {
    resources: { cpus: 2, memoryBytes: 2 * 1024 ** 3, pids: 256 },
    temporaryStorage: { homeBytes: 128 * 1024 ** 2, tempBytes: 64 * 1024 ** 2 },
    network: { kind: 'restricted_https', destinations: endpoints.map((hostname) => ({ hostname, port: 443 })) },
    execution: { kind: 'deadline', timeoutMs: login ? 780_000 : 150_000 },
    deadlines: { startupMs: 60_000, cleanupMs: 30_000 },
    streams: SANDBOX_DEFAULT_STREAM_LIMITS, transfers: SANDBOX_DEFAULT_TRANSFER_BUFFERS,
  } });
}
