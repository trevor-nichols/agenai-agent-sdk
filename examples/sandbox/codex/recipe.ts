// ------------------------------------------------------------------------------------------------
//                recipe.ts - Native Codex exec command and public preflight
// ------------------------------------------------------------------------------------------------

import type { SandboxProcessInput } from '@agen-ai/sandbox';
import type { SandboxCodexPreflight } from './types.js';

export function codexProcess(executable: string, cwd: string, apiKey: string,
  egress: Readonly<Record<string, string>>): SandboxProcessInput {
  return {
    executable, cwd,
    args: [
      '--no-daemon', '--ask-for-approval', 'never', '-c', 'model_reasoning_effort="low"',
      '-c', 'forced_login_method="api"', '-c', 'cli_auth_credentials_store="ephemeral"',
      'exec', '--json', '--color', 'never', '--skip-git-repo-check', '--sandbox', 'danger-full-access',
      '--model', 'gpt-6-luna', '-',
    ],
    env: {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/home/sandbox', TMPDIR: '/tmp', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
      CODEX_HOME: '/home/sandbox', ...egress, CODEX_API_KEY: apiKey,
    },
  };
}

export function codexPreflight(): SandboxCodexPreflight {
  return Object.freeze({
    provider: 'codex', transport: 'native_cli_exec', credentialRoute: 'api_key',
    sourceKind: 'explicit_api_key', refresh: 'not_applicable', nativeDestination: 'CODEX_API_KEY',
    model: 'gpt-6-luna', reasoning: 'low',
    httpsDestinations: Object.freeze(['https://api.openai.com:443']),
    endpointEvidence: 'observed_in_native_qualification',
    nativeQualification: 'recorded_linux_x64_and_desktop_native_arm64',
    preparation: 'caller_must_verify_image_binary_platform_and_empty_configuration',
  });
}
