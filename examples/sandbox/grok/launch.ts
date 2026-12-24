import type { Sandbox } from '@agen-ai/sandbox';
import { captureSandboxApiKey, captureSandboxRecipeFields, parseSandboxCliExecutable, sandboxNativeEgress, throwIfSandboxReservationCancelled } from '../credentials/index.js';
import type { SandboxApiKeyCredential } from '../credentials/index.js';

const destinations = Object.freeze(['https://api.x.ai:443/v1/chat/completions', 'https://api.x.ai:443/v1/models',
  'https://api.x.ai:443/v1/api-key']);

export type SandboxGrokCredential = SandboxApiKeyCredential;
export interface SandboxGrokInput<Credential extends SandboxGrokCredential = SandboxGrokCredential> {
  readonly credential: Credential;
  readonly guestExecutable: '/opt/agenai/native/grok';
  readonly signal?: AbortSignal;
}

export function reserveSandboxGrok(sandbox: Sandbox, input: SandboxGrokInput) {
  const fields = captureSandboxRecipeFields(input, ['credential', 'guestExecutable'], ['signal']);
  const signal = fields.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Select an optional Grok cancellation signal.');
  const apiKey = captureSandboxApiKey(fields.credential);
  const executable = parseSandboxCliExecutable(fields.guestExecutable);
  if (executable !== '/opt/agenai/native/grok' || sandbox.workspace !== '/workspace/work') {
    throw new TypeError('The prepared Grok layout does not match this recipe.');
  }
  const egress = sandboxNativeEgress(sandbox, destinations);
  throwIfSandboxReservationCancelled(signal);
  const reservation = sandbox.reserveProcess({
    executable: '/bin/sh',
    args: ['/opt/agenai/examples/grok/launch-grok.sh'], cwd: sandbox.workspace,
    env: {
      HOME: '/home/sandbox', TMPDIR: '/tmp', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
      XDG_CONFIG_HOME: '/home/sandbox/config', XDG_DATA_HOME: '/home/sandbox/data',
      XDG_CACHE_HOME: '/home/sandbox/cache', XDG_STATE_HOME: '/home/sandbox/state', XDG_RUNTIME_DIR: '/home/sandbox/runtime',
      GROK_HOME: '/home/sandbox/grok', XAI_API_KEY: apiKey, GROK_XAI_API_BASE_URL: 'https://api.x.ai/v1',
      GROK_WORKER_THREADS: '1', GROK_SUBAGENT_WORKER_THREADS: '1', GROK_GIX_STATUS_THREADS: '1', RUST_LOG: 'error',
      ...egress,
    },
  });
  return Object.freeze({ reservation, preflight: Object.freeze({
    provider: 'grok', transport: 'acp_schema_v1.23.0', credentialRoute: 'api_key',
    sourceKind: 'explicit_api_key', refresh: 'not_applicable',
    nativeDestination: 'XAI_API_KEY', model: 'grok-build-0.1',
    httpsDestinations: destinations, endpointEvidence: 'observed_in_native_qualification',
    nativeQualification: 'recorded_linux_x64_and_desktop_native_arm64',
    preparation: 'caller_must_verify_image_binary_platform_and_empty_configuration',
  }) });
}
