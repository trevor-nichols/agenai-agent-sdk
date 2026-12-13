import type { SandboxProcessInput } from '@agen-ai/sandbox';
import type { SandboxCodexPreflight } from './types.js';

export function codexProcess(executable: string, cwd: string,
  credential: Readonly<{ kind: 'api_key'; value: string }> | Readonly<{ kind: 'auth_json' }>,
  egress: Readonly<Record<string, string>>): SandboxProcessInput {
  const key = credential.kind === 'api_key';
  return {
    executable, cwd,
    args: [
      '--no-daemon', '--ask-for-approval', 'never', '-c', 'model_reasoning_effort="low"',
      '-c', key ? 'forced_login_method="api"' : 'forced_login_method="chatgpt"',
      '-c', key ? 'cli_auth_credentials_store="ephemeral"' : 'cli_auth_credentials_store="file"',
      'exec', '--json', '--color', 'never', '--skip-git-repo-check', '--sandbox', 'danger-full-access',
      '--model', 'gpt-6-luna', '-',
    ],
    env: {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/home/sandbox', TMPDIR: '/tmp', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
      // Codex refuses a missing CODEX_HOME; only the file route's bootstrap creates the private credential directory.
      CODEX_HOME: key ? '/home/sandbox' : '/home/sandbox/.agenai-credentials', ...egress,
      ...(key ? { CODEX_API_KEY: credential.value } : {}),
    },
  };
}

export function codexPreflight(route: 'api_key' | 'auth_json', lineage: 'caller_quiescent' | 'access_token_only' = 'caller_quiescent'): SandboxCodexPreflight {
  return Object.freeze({
    provider: 'codex', transport: 'native_cli_exec', credentialRoute: route,
    sourceKind: route === 'api_key' ? 'explicit_api_key' : 'explicit_native_auth_file',
    refresh: route === 'api_key' ? 'not_applicable' : lineage === 'access_token_only' ? 'disabled' : 'native_owned',
    nativeDestination: route === 'api_key' ? 'CODEX_API_KEY' : '/home/sandbox/.agenai-credentials/auth.json',
    model: 'gpt-6-luna', reasoning: 'low',
    httpsDestinations: Object.freeze(route === 'api_key' ? ['https://api.openai.com:443']
      : ['https://chatgpt.com:443', 'https://auth.openai.com:443']),
    endpointEvidence: route === 'api_key' ? 'observed_in_native_qualification' : 'pinned_native_source',
    nativeQualification: route === 'api_key' ? 'recorded_linux_x64_and_desktop_native_arm64' : 'see_handoff_for_exact_route_and_platform_evidence',
    preparation: 'caller_must_verify_image_binary_platform_and_empty_configuration',
  });
}
