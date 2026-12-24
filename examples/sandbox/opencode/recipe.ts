// ------------------------------------------------------------------------------------------------
//                recipe.ts - Prepare native OpenCode without overriding installed plugin selection
// ------------------------------------------------------------------------------------------------

import type { Sandbox } from '@agen-ai/sandbox';

export function openCodeProcess(sandbox: Sandbox, task: string, model: string,
  egress: Readonly<Record<string, string>>, credential: Readonly<{ kind: 'provider_key_file' }> | Readonly<{ kind: 'anthropic_env'; key: string }>) {
  const imported = credential.kind === 'provider_key_file';
  return { executable: '/opt/agenai/native/opencode', cwd: sandbox.workspace,
    args: ['run', '--standalone', '--format', 'json', '--model', model, '--agent', 'build', '--auto', '--', task],
    env: {
      HOME: '/home/sandbox', TMPDIR: '/tmp', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
      XDG_CONFIG_HOME: '/home/sandbox/config', XDG_DATA_HOME: '/home/sandbox/data',
      XDG_CACHE_HOME: '/home/sandbox/cache', XDG_STATE_HOME: '/home/sandbox/state', XDG_RUNTIME_DIR: '/home/sandbox/runtime',
      ...(credential.kind === 'anthropic_env' ? { ANTHROPIC_API_KEY: credential.key } : {}),
      OPENCODE_DB: imported ? '/home/sandbox/.agenai-credentials/opencode.db' : '/home/sandbox/data/opencode/opencode.db',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model,
        ...(!imported ? { providers: { anthropic: { settings: { baseURL: 'https://api.anthropic.com/v1' } } } } : {}),
        default_agent: 'build' }),
      ...egress,
    } };
}
