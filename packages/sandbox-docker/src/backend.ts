// ------------------------------------------------------------------------------------------------
//                backend.ts - Uncoordinated Docker backend from captured internal configuration
// ------------------------------------------------------------------------------------------------

import { SandboxUnsupportedError } from '@agen-ai/sandbox';
import type { SandboxBackend } from '@agen-ai/sandbox';
import { createSandboxBackend } from '@agen-ai/sandbox/backend';
import { DOCKER_BACKEND_ID } from './policy/config.js';
import type { DockerSandboxConfig } from './policy/config.js';
import { dockerBackendRevision } from './policy/profiles.js';
import { reconcileDocker } from './recovery/reconcile.js';
import type { DockerApi } from './resources/api.js';
import { DockerResourceOwner } from './resources/owner.js';

export function createConfiguredBackend(config: DockerSandboxConfig, api: DockerApi,
  observe?: (owner: DockerResourceOwner) => void): SandboxBackend {
  if (config.coordination !== undefined || config.account && config.profile !== 'linux-x64') {
    throw new SandboxUnsupportedError('This backend requires an uncoordinated profile and managed accounts require Linux.');
  }
  const restrictedHttps = config.egress !== undefined;
  return createSandboxBackend({
    support: { backendId: DOCKER_BACKEND_ID, backendRevision: dockerBackendRevision(config.profile),
      networkModes: restrictedHttps ? ['isolated', 'outbound', 'restricted_https'] : ['isolated', 'outbound'], workspaceDiskQuota: false,
      networkAllowlist: restrictedHttps ? { kind: 'https_connect', maxDestinations: 128 } : false, independentProcessTermination: false,
      files: config.filesystem !== undefined ? { read: true, write: true } : false,
      transferSymlinks: { kind: 'preserve_internal', import: 'empty_workspace' } },
    reserve(request) {
      const owner = new DockerResourceOwner(api, config, request);
      observe?.(owner);
      return owner;
    },
    reconcile(record, operation) { return reconcileDocker(api, config, record, operation); },
  });
}
