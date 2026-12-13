// ------------------------------------------------------------------------------------------------
//                environment.test.ts - Native Grok launch, discovery and additive plugin settings
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAgentEnvironmentId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

test('Grok inherits ambient environment or the application replacement and leaves home at the harness default unless selected', async (t) => {
  const previous = process.env.GROK_SDK_ENV_TEST_SENTINEL;
  process.env.GROK_SDK_ENV_TEST_SENTINEL = 'inherited-value';
  t.after(() => {
    if (previous === undefined) delete process.env.GROK_SDK_ENV_TEST_SENTINEL;
    else process.env.GROK_SDK_ENV_TEST_SENTINEL = previous;
  });
  const inherited = createGrokBuildAdapterHarness('scripted', [], [], { inheritEnvironment: true });
  t.after(inherited.cleanup);
  await inherited.createSession();
  const launched = inherited.peer.launches[0]!;
  assert.equal(launched.env.GROK_SDK_ENV_TEST_SENTINEL, 'inherited-value');
  assert.equal(launched.env.GROK_HOME, process.env.GROK_HOME);

  const homePath = join(inherited.workspaceRoot, 'configured-home');
  const env = { PATH: '/usr/bin:/bin', HOME: inherited.workspaceRoot, HTTPS_PROXY: 'https://fixture.example:8080',
    GROK_LOG_FILE: join(inherited.workspaceRoot, 'extra.log'), EXPLICIT_SENTINEL: 'explicit-value' };
  const explicit = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { homePath, env, clientInfo: { name: 'fixture-client', version: '4.2.0' } },
  });
  t.after(explicit.cleanup);
  await explicit.createSession();
  assert.deepEqual(explicit.peer.launches[0]?.env, { ...env, GROK_HOME: homePath });
  const initialize = explicit.peer.received.find(({ method }) => method === 'initialize');
  assert.deepEqual((initialize?.params as { clientInfo: unknown }).clientInfo, { name: 'fixture-client', version: '4.2.0' });
});

test('credentialed readiness and authentication state use ACP while CLI probes omit credentials', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenai-grok-probe-environment-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binaryPath = join(root, 'grok');
  const logs = join(root, 'probe.log');
  await writeFile(binaryPath, [
    '#!/bin/sh',
    'printf "%s:%s:%s:%s\\n" "$1" "${XAI_API_KEY+present}" "${GROK_AUTH_PROVIDER_COMMAND+present}" "$ARB_SENTINEL" >> "$PROBE_LOG"',
    'case "$1" in',
    '--version) echo "grok 1.0.88 (fixture) [stable]" ;;',
    '--help) echo "--permission-mode <MODE> [possible values: default, auto]" ;;',
    'models) echo "You are logged in." ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o700 });
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    binaryPath, env: { XAI_API_KEY: 'fixture-key', GROK_AUTH_PROVIDER_COMMAND: 'fixture-command', ARB_SENTINEL: 'allowed', PROBE_LOG: logs },
  } });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  const readiness = await instance.checkReadiness();
  assert.deepEqual(readiness.diagnostics.data, { authentication: { route: 'harness_login', environmentMethod: 'api_key' } });
  await instance.configuration?.listConfiguration();
  assert.equal((await instance.authenticationState?.read())?.status, 'authenticated');
  assert.deepEqual((await readFile(logs, 'utf8')).trim().split('\n').sort(), ['--help:::allowed', '--version:::allowed']);
  assert.ok(harness.peer.received.some(({ method, params }) => method === 'authenticate'
    && (params as { methodId: string }).methodId === 'xai.api_key'));
  await harness.createSession();
  assert.deepEqual(harness.peer.launches.at(-1)?.env, { XAI_API_KEY: 'fixture-key', GROK_AUTH_PROVIDER_COMMAND: 'fixture-command',
    ARB_SENTINEL: 'allowed', PROBE_LOG: logs });
});

for (const resume of [false, true]) {
  test(`additive plugin paths reach Grok's own session/${resume ? 'load' : 'new'}`, async (t) => {
    const seen: Array<readonly [string, string | null]> = [];
    const pluginDirs = ['/fixture/plugin-one', '/fixture/plugin-two'];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      async additionalPluginDirectories(input) {
        seen.push([input.workingDirectory, input.providerConversationId]);
        return pluginDirs;
      },
    } });
    t.after(harness.cleanup);
    await (resume ? harness.openSession() : harness.createSession());
    const method = resume ? 'session/load' : 'session/new';
    const frame = harness.peer.received.find((message) => message.method === method);
    assert.deepEqual((frame?.params as { _meta: unknown })._meta, { pluginDirs });
    assert.deepEqual(seen, [[harness.workspaceRoot, resume ? GROK_BUILD_TEST_THREAD_ID : null]]);
  });
}

test('Grok discovery reads workspace skills without a session and applies an opted-in policy', async (t) => {
  let directory = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: { onRequest(message) {
      if (message.method !== '_x.ai/skills/list') return undefined;
      return { result: { skills: [{ name: 'review', description: 'Review https://test:fake-proof-secret@fixture.example/source',
        path: join(directory, '.grok/skills/review/SKILL.md'), scope: 'local', enabled: true,
      }] } };
    } },
  });
  t.after(harness.cleanup);
  directory = harness.workspaceRoot;
  const { environment } = await harness.instance;
  assert.ok(environment.kind === 'read');
  const snapshot = await environment.readEnvironment({
    environmentId: parseAgentEnvironmentId('fixture-environment'),
    configuration: grokBuildSessionContext().configuration,
    workingDirectory: directory,
    signal: new AbortController().signal,
  });
  assert.equal(snapshot.content.kind, 'available');
  assert.ok(snapshot.content.kind === 'available');
  assert.deepEqual(snapshot.content.catalog.content.map(({ name, summary }) => [name, summary]), [['review', 'Review [redacted-url]']]);
  assert.deepEqual([snapshot.extensions, snapshot.integrations].map((domain) =>
    domain.kind === 'unavailable' ? domain.reasons : domain.kind), [['missing_metadata'], ['missing_metadata']]);
  assert.deepEqual(harness.peer.received.map(({ method }) => method), ['initialize', '_x.ai/skills/list']);
});

test('Grok associates a manifestless plugin skill with its native command', async (t) => {
  const root = '/fixture/plugins/review-tools';
  const path = `${root}/skills/review/SKILL.md`;
  const commands = [{ name: 'review', description: 'Review changes.', input: null, _meta: {
    scope: 'local', path, bareName: 'review', qualifiedName: 'review-tools:review', pluginName: 'review-tools',
  } }];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    commands,
    onRequest({ method }): { result: GrokBuildJson } | undefined {
      switch (method) {
        case '_x.ai/skills/list':
          return { result: { skills: [{
            name: 'review', description: 'Review changes.', path, scope: 'plugin', plugin_name: 'review-tools',
            enabled: true, user_invocable: true, disable_model_invocation: true,
          }] } };
        case '_x.ai/plugins/list':
          return { result: { plugins: [{
            name: 'review-tools', id: 'cli/0968843f/review-tools', root, scope: 'cli', trusted: true, enabled: true,
            version: null, description: null, skillCount: 1, skillNames: ['review'], agentCount: 0,
            hookStatus: 'none', hookCount: 0, mcpServerCount: 0, mcpStatus: 'none',
          }] } };
        case '_x.ai/mcp/list':
          return { result: { servers: [] } };
        default:
          return undefined;
      }
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const events = await Array.fromAsync(execution.outputs);
  const terminal = events.at(-1);
  assert.equal(terminal?.kind === 'event' ? terminal.event.type : null, 'turn.completed');
  assert.equal(session.environment.kind, 'read');
  const snapshot = await session.environment.readEnvironment({
    environmentId: parseAgentEnvironmentId('fixture-plugin'), signal: new AbortController().signal,
  });
  assert.equal(snapshot.extensions.kind, 'available');
  assert.equal(snapshot.content.kind, 'available');
  const [extension] = snapshot.extensions.catalog.extensions;
  const [skill] = snapshot.content.catalog.content;
  assert.equal(extension?.name, 'review-tools');
  assert.equal(extension.version, undefined);
  assert.equal(extension.summary, undefined);
  assert.equal(skill?.name, 'review');
  assert.equal(skill.invocation, 'user_only');
  assert.equal(skill.extension?.extensionId, extension.extensionId);
  assert.deepEqual(extension.components.map((component) => component.kind === 'skill' ? component.target?.id : null), [skill.contentId]);
});

test('rotating the application environment authority prevents the old session from sending its next prompt', async (t) => {
  let generation = 'first';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { environmentAuthority: async () => generation },
  });
  t.after(harness.cleanup);
  await harness.openSession();
  generation = 'second';
  const session = await harness.openSession();
  const execution = session.startTurn({
    turnId: parseAgentTurnId('authority-fixture'), interactionMode: 'default', parts: [{ type: 'text', text: 'Use the workspace.' }],
  });
  await assert.rejects(Array.fromAsync(execution.outputs), /grok_build_environment_source_changed/u);
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/prompt'), []);
});
