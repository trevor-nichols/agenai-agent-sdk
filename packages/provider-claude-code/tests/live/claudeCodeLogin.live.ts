// ------------------------------------------------------------------------------------------------
//                claudeCodeLogin.live.ts - Owner-attended Claude Code login and sign-out (E7, M11-7)
// ------------------------------------------------------------------------------------------------
// AGEN_AI_LIVE_SMOKE=1 and AGEN_AI_LIVE_SMOKE_LOGIN_FLOW=terminal opt in. The login runs in a throwaway
// CLAUDE_CONFIG_DIR: the test prints the command Claude Code's own login needs, waits for the person to
// complete it in their terminal, expects ready, then signs out and expects missing_credentials.
// `pnpm test:live:login` runs it outside the home guard: the person's terminal has the real home, and
// on macOS Claude Code keeps the login in the login Keychain, which a throwaway HOME cannot find.

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { CLAUDE_CODE_PROVIDER_DESCRIPTION } from '@agen-ai/provider-claude-code';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

const settings = readLiveSmokeSettings('claude_code', { apiKeyVariables: CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.apiKey });
const enabled = settings.enabled && settings.loginFlow === 'terminal' && settings.credentials !== 'api-key';

test('owner-attended Claude Code login through the authentication port', { timeout: 1_800_000 }, async (t) => {
  if (!enabled) return t.skip('Set AGEN_AI_LIVE_SMOKE=1 and AGEN_AI_LIVE_SMOKE_LOGIN_FLOW=terminal with the owner present, without AGEN_AI_LIVE_SMOKE_CREDENTIALS=api-key.');
  const configDir = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-login-')));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && entry[0] !== 'ANTHROPIC_API_KEY'));
  const driver = createClaudeCodeProviderDriver({ configDir, env });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-live-login'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  assert.equal((await instance.checkReadiness()).status, 'missing_credentials');
  assert.equal(instance.adapter.authentication.kind, 'supported');
  if (instance.adapter.authentication.kind !== 'supported') return;
  let completed = false;
  for await (const output of instance.adapter.authentication.start({ attemptId: 'live-login', flow: 'terminal' })) {
    if (output.kind !== 'authentication') continue;
    const progress = output.progress as { status: string; interaction?: { kind: string; command?: string; args?: readonly string[] } };
    if (progress.interaction?.kind === 'command') {
      process.stdout.write(`Run in your terminal: ${[progress.interaction.command, ...(progress.interaction.args ?? [])].join(' ')}\n`);
    }
    if (progress.status === 'completed') completed = true;
  }
  assert.ok(completed);
  assert.equal((await instance.checkReadiness()).status, 'ready');
  const signedOut = await instance.adapter.authentication.signOut?.();
  assert.equal(signedOut?.status, 'completed');
  assert.equal((await instance.checkReadiness()).status, 'missing_credentials');
});
