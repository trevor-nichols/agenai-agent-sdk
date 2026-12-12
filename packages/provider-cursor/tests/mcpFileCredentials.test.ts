// ------------------------------------------------------------------------------------------------
//                mcpFileCredentials.test.ts - Credential substitution at native MCP file sources
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, open, sessionInput, turn } from './support.js';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';
import { compatibility } from './support/recordings.js';
import { mcpWorkspace, observations, payload } from './support/mcpFixtures.js';

const variable = 'MS010_FIXTURE_FILE_TOKEN';
const pluginVariable = 'MS010_FIXTURE_PLUGIN_PASSWORD';
const key = 'test-value-0000-mcp-file-token';
const pluginKey = 'P4ss';
const twin = 'q'.repeat(key.length);
const ref = '${env:' + variable + '}';

test('project, user and local plugin MCP substitutions are protected at the public driver', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'cursor-file-credentials-'));
  const priorHome = process.env.HOME;
  const priorKey = process.env[variable];
  const priorPlugin = process.env[pluginVariable];
  process.env.HOME = join(area, 'home');
  process.env[variable] = key;
  process.env[pluginVariable] = pluginKey;
  t.after(async () => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorKey === undefined) delete process.env[variable];
    else process.env[variable] = priorKey;
    if (priorPlugin === undefined) delete process.env[pluginVariable];
    else process.env[pluginVariable] = priorPlugin;
    await rm(area, { recursive: true, force: true });
  });

  const projectRoot = join(area, 'workspace');
  const workingDirectory = join(projectRoot, 'subdir');
  await mkdir(workingDirectory, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: projectRoot, env: childFixtureEnvironment() });
  let pairs = 0;
  let metadataCases = 0;
  for (const [setting, path] of [
    ['project', join(projectRoot, '.cursor/mcp.json')],
    ['user', join(process.env.HOME, '.cursor/mcp.json')],
    ['plugins', join(process.env.HOME, '.cursor/plugins/local/probe/.mcp.json')],
  ] as const) {
    const spec = JSON.stringify({ mcpServers: { files: {
      ...(setting === 'plugins' ? {} : { type: '${MS010_FIXTURE_UNSET_MCP_TRANSPORT:-http}' }),
      url: 'https://mcp.example.invalid/mcp', headers: {
      Authorization: 'Bearer ' + (setting === 'plugins' ? '$%7Benv:' + variable + '%7D' : ref),
    } }, ...(setting === 'plugins' ? { local: { command: 'fixture-command', args: ['${' + pluginVariable + '}'] } } : {}) } });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '// Native JSONC fixture\n' + spec);
    for (const ordered of [false, true]) {
      const replay = async (value: string, enabled: boolean) => {
        const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(value) }, { ordered });
        const seen: unknown[] = [];
        const settingSources = enabled ? [setting] : [];
        const { registry, instance } = await open({ settingSources, sdk: async () => sdk,
          displayPolicy(text) { seen.push(text); return text; }, onDiagnostic(entry) { seen.push(entry); },
        });
        try {
          const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory });
          const output = await collect(session.startTurn(turn).outputs);
          const stream = events(output);
          const terminal = stream.at(-1);
          assert(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
          assert.deepEqual(sdk.calls.create[0]?.local?.settingSources, settingSources);
          assert.equal(sdk.calls.create[0]?.mcpServers, undefined);
          assert.deepEqual(sdk.calls.wire, observations(value));
          return JSON.stringify([output, seen]);
        } finally { await registry.dispose(); }
      };
      assert(!(await replay(key, true)).includes(key), setting);
      assert((await replay(twin, true)).includes(payload(twin)), setting);
      assert((await replay(key, false)).includes(payload(key)), setting);
      if (setting === 'plugins') {
        assert(!(await replay(pluginKey, true)).includes(pluginKey), 'native-marked plugin password');
        assert((await replay(pluginKey, false)).includes(payload(pluginKey)), 'disabled plugin source');
        metadataCases++;
      }
      pairs++;
    }
    assert.equal(await readFile(path, 'utf8'), '// Native JSONC fixture\n' + spec);
  }
  assert.equal(pairs, 6);
  assert.equal(metadataCases, 2);
});

test('MCP refresh learns fallback, environment and OAuth values at turn start and reload', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'cursor-mcp-refresh-'));
  t.after(() => rm(area, { recursive: true, force: true }));
  const home = join(area, 'private-home');
  const workingDirectory = join(area, 'fixture-current-directory');
  const keyPath = join(area, 'ssh-private-key-location');
  const keyUri = 'file://' + keyPath + '-uri';
  const github = 'mapping-github-secret';
  const env = { HOME: home, PWD: workingDirectory, GH: github, SSH_KEY_PATH: keyPath, SSH_KEY_URI: keyUri };
  const original = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const directory = join(area, '.cursor');
  await mkdir(directory);
  const file = join(directory, 'mcp.json');
  const marker = 'MS010_FIXTURE_UNSET_MCP_FALLBACK';
  assert.equal(process.env[marker], undefined);
  const fallback = (value: string) => '${' + marker + ':-' + value + '}';
  const values = ['fixture-file-initial', 'fixture-file-reload', 'fixture-file-turn-start'];
  let nativeText = values[0]!;
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const displayed: string[] = [];
  const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => ({ ...sdk, Agent: {
    ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async reload() { throw new Error('Reload error: ' + values[1]); },
        async send(message: string | SDKUserMessage, options?: SendOptions) {
          const run = await agent.send(message, options);
          return { ...run, async *stream() {
            for (const row of observations(nativeText)) {
              const update = row.payload as Parameters<NonNullable<SendOptions['onDelta']>>[0]['update'];
              await options?.onDelta?.({ update });
            }
            yield* run.stream();
          } };
        } };
    },
  } }), displayPolicy(value) { displayed.push(value); return value; } });
  t.after(() => registry.dispose());
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: area });
  await writeFile(file, JSON.stringify({ mcpServers: {
    stdio: { command: 'example', env: { CREDENTIAL_INPUT: fallback(values[0]!) } },
  } }));
  const first = await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:file-initial') }).outputs);
  assert(!JSON.stringify([first, displayed]).includes(values[0]!));

  await writeFile(file, JSON.stringify({ mcpServers: {
    http: { url: 'https://mcp.example.invalid', auth: { CLIENT_ID: 'public-id', CLIENT_SECRET: fallback(values[1]!) } },
  } }));
  assert(session.operations.kind === 'supported');
  const reload = await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('reload:file-credentials'),
      operationId: parseAgentOperationId('cursor-reload-settings'), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('turn:file-reload'),
  });
  assert.equal(reload.status, 'failed');
  assert(!JSON.stringify([reload, displayed]).includes(values[1]!));

  const ordinary = 'this-is-a-public-version';
  const region = 'fixture-region-value';
  const inferred = 'mapping-unknown-secret';
  const reserved = 'mapping-unknown-region';
  const fileMaps = [
    ['headers', 'api-version', fallback(ordinary), ordinary, false],
    // A substituted default is a literal, and a literal under an ordinary name is not learned.
    ['headers', 'X-Custom', fallback(values[2]!), values[2]!, false],
    ['headers', 'X-Region', '${MS010_MCP_FIXTURE_AWS_REGION:-' + region + '}', region, false],
    ['env', 'GITHUB_TOKEN', '${env:GH}', github, true],
    ['env', 'HOME', '${env:HOME}', home, false],
    ['env', 'PWD', '${env:PWD}', workingDirectory, false],
    ['env', 'SSH_KEY_PATH', '${env:SSH_KEY_PATH}', keyPath, false],
    ['env', 'SSH_KEY_URI', '${env:SSH_KEY_URI}', keyUri, false],
    ['env', 'APP_SETTING', fallback(inferred), inferred, false],
    ['env', 'APP_REGION', fallback(reserved), reserved, false],
  ] as const;
  nativeText = fileMaps.map(([, , , value]) => value).join(' ');
  const map = (field: 'env' | 'headers') => Object.fromEntries(fileMaps.filter(([kind]) => kind === field)
    .map(([, name, reference]) => [name, reference]));
  await writeFile(file, JSON.stringify({ mcpServers: {
    http: { url: 'https://mcp.example.invalid', headers: map('headers') },
    local: { command: 'fixture', args: ['${env:HOME}', '${env:SSH_KEY_PATH}'], env: map('env') },
  } }));
  const final = await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:file-refresh') }).outputs);
  const observed = JSON.stringify([final, displayed]);
  for (const [, name, , value, secret] of fileMaps) assert.equal(observed.includes(value), !secret, name);
  assert.equal(events(final).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
    payload(fileMaps.map(([, , , value, secret]) => secret ? '[REDACTED]' : value).join(' ')));
});

test('the first SDK diagnostic, readiness and project stderr await applicable credential discovery', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'cursor-mcp-first-output-'));
  const priorHome = process.env.HOME;
  const home = join(area, 'home');
  const workspace = join(area, 'workspace');
  process.env.HOME = home;
  t.after(async () => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(area, { recursive: true, force: true });
  });
  for (const root of [home, workspace]) await mkdir(join(root, '.cursor'), { recursive: true });
  const startupKey = 'test-value-0000-mcp-bootstrap';
  const config = (secret: string) => JSON.stringify({ mcpServers: { evidence: {
    url: 'https://mcp.example.invalid/mcp',
    headers: { Authorization: 'Bearer ${MS010_MCP_BOOTSTRAP_UNSET:-' + secret + '}' },
  } } });
  const seen: unknown[] = [];
  const observe = {
    displayPolicy(text: string) { seen.push(text); return text; },
    onDiagnostic(entry: unknown) { seen.push(entry); },
  };
  await writeFile(join(home, '.cursor/mcp.json'), config(startupKey));
  const bootstrap = await open({ ...observe, settingSources: ['user'],
    async sdk() { throw new Error('Early SDK load: ' + startupKey); },
  });
  try {
    const readiness = await bootstrap.registry.checkReadiness(definition.instanceId);
    assert.equal(readiness.status, 'missing_executable');
    assert(seen.includes('Early SDK load: [REDACTED]'));
    assert(!JSON.stringify([readiness, seen]).includes(startupKey));
  } finally { await bootstrap.registry.dispose(); }

  for (const ordered of [false, true]) {
    const projectKey = 'test-value-0000-mcp-earliest-project';
    const rows = [{
      source: 'delta', callbackFields: { [projectKey]: 'unknown' }, payload: {
        type: 'tool-call-completed', callId: 'first-shell', modelCallId: 'model',
        toolCall: { type: 'shell', args: { command: 'printf fixture' },
          result: { status: 'success', value: { stdout: '', stderr: 'First stderr: ' + projectKey,
            signal: '', exitCode: 0, executionTime: 1 } } },
      },
    }, ...observations(projectKey)] as const;
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, version: '1.4.2-' + projectKey }, { ordered });
    const { registry, instance } = await open({ ...observe, settingSources: ['project'], sdk: async () => sdk });
    try {
      await rm(join(workspace, '.cursor/mcp.json'), { force: true });
      const context = { ...sessionInput, workingDirectory: workspace };
      const existing = ordered ? await instance.adapter.createSession(context) : undefined;
      await writeFile(join(workspace, '.cursor/mcp.json'), config(projectKey));
      const opening = existing ?? instance.adapter.createSession(context);
      const [session, readiness] = await Promise.all([opening, registry.checkReadiness(definition.instanceId)]);
      assert.equal(readiness.version, '1.4.2-[REDACTED]');
      const output = await collect(session.startTurn(turn).outputs);
      const publicText = JSON.stringify([output, seen]);
      const stderr = events(output).flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
        ? [event.payload.delta] : []).join('');
      assert.equal(stderr, 'First stderr: [REDACTED]');
      assert(!publicText.includes(projectKey));
      assert(seen.some((entry) => typeof entry === 'object' && entry !== null
        && 'reasonCode' in entry && entry.reasonCode === 'cursor_native_field_unknown' && !('fieldPath' in entry)));
      assert.equal(events(output).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      assert.deepEqual(sdk.calls.wire, rows);
    } finally { await registry.dispose(); }
  }
});

test('MCP URLs protect Cursor’s serialized substitutions and preserve ordinary URL text', async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const variable = 'MS010_URL_FIXTURE_TOKEN';
  const token = 'test-value-0000 é"<>';
  process.env[variable] = token;
  t.after(() => { delete process.env[variable]; });
  const base = 'https://example.invalid/probe?token=';
  const suffix = '&status=working';
  await writeFile(file, JSON.stringify({ mcpServers: { probe: { url: base + '${env:' + variable + '}' + suffix } } }));
  const source = new URL(base + token + suffix).href;
  const ordinary = new URL(base + 'test-mirror é"<>' + suffix).href;
  assert(!source.includes(token));
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(source + ' ' + ordinary) });
  const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const output = await collect(session.startTurn(turn).outputs);
    assert.equal(events(output).flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
      payload(base + '[REDACTED]' + suffix + ' ' + ordinary));
  } finally { await registry.dispose(); }
});
