// ------------------------------------------------------------------------------------------------
//                controls.ts - A fresh Claude session through Agent Host and the installed Anthropic SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { CLAUDE_CODE_PROVIDER_KEY, parseClaudeCodeControlReceipt } from '@agen-ai/provider-claude-code';
import {
  createClaudeCodeControlledProvider, type ClaudeCodeApprovedSources, type ClaudeCodeControlledProviderOptions,
} from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';

const model = 'claude-fixture-1';
const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const response = (data: unknown) => ({
  type: 'control_response', response: { subtype: 'success', request_id: randomUUID(), response: data },
});

const pluginName = 'private-example-plugin';
const serverName = 'private-example-server';
const login = 'scripted-user@example.invalid';
const user = { language: 'French' };
const project = { outputStyle: 'Explanatory' };
const local = { respectGitignore: true };

async function settingsFile(path: string, value: object) {
  const contents = JSON.stringify(value) + '\n';
  await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
  return createHash('sha256').update(contents).digest('hex');
}

export async function signedInClaudeFixture(root: string) {
  const configDir = join(root, 'state');
  const workingDirectory = join(root, 'trial');
  const projectSettings = join(workingDirectory, '.claude');
  const autoMemoryDirectory = join(root, 'private-memory');
  const plansDirectory = join(workingDirectory, 'private-plans');
  const plugin = join(root, pluginName);
  const command = join(root, 'private-command');
  for (const path of [configDir, workingDirectory, projectSettings, autoMemoryDirectory, plansDirectory,
    plugin, join(plugin, '.claude-plugin'), join(plugin, 'commands')]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: pluginName }), { mode: 0o600 });
  await writeFile(join(plugin, 'commands', 'example.md'), 'Private example command.\n', { mode: 0o600 });
  await writeFile(command, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const settingFiles = {
    user: await settingsFile(join(configDir, 'settings.json'), user),
    project: await settingsFile(join(projectSettings, 'settings.json'), project),
    local: await settingsFile(join(projectSettings, 'settings.local.json'), local),
  };
  const approvedSources = {
    settingFiles, settings: { disableAllHooks: true }, autoMemoryDirectory, plansDirectory, plugins: [plugin],
    mcpServers: { [serverName]: { type: 'stdio', command, args: ['private-example-argument'] } },
  } as const satisfies Required<ClaudeCodeApprovedSources>;
  // The child receives the plans path relative to its cwd and the separate memory path as an absolute path.
  const settings = { ...approvedSources.settings, autoMemoryDirectory, plansDirectory: 'private-plans' };
  const cli = await claudeFixture(root, 'low', { registered: settings });
  const text = 'Complete one private scripted task.';
  return {
    workingDirectory, approvedSources, model, cli, text,
    options: {
      configDir, pathToClaudeCodeExecutable: cli.command, env: { HOME: root, PATH: dirname(process.execPath) },
      readAuthority: () => 'private-registration-revision',
    },
    checkPrivacy(value: unknown) {
      const json = JSON.stringify(value);
      for (const marker of [root, login, text, pluginName, serverName, 'private-example-argument', 'private-command', 'private-memory',
        'private-plans', 'private-registration-revision', user.language, project.outputStyle, 'respectGitignore',
        'disableAllHooks', ...Object.values(settingFiles)]) assert.equal(json.includes(marker), false);
    },
    checkWire: () => cli.verifyWire({ settings, plugin, mcpServers: approvedSources.mcpServers }),
  };
}

// The real peer writes into a local scripted CLI. Synthetic configuration belongs to the executable,
// so the controlled process does not need extra settings or a testing exception in its environment.
type CompactionReport = {
  settings: { autoCompactEnabled: true; autoCompactWindow?: number };
  threshold: number;
  percent?: number;
};
type ClaudeFixtureOptions = {
  registered?: object;
  structured?: {
    route: 'api-key' | 'harness-login';
    result: { stop_reason: 'refusal' | 'tool_use' | 'end_turn'; result: string; structured_output?: object };
    compaction?: CompactionReport;
  };
};

export async function claudeFixture(root: string, applied: 'low' | 'high', options: ClaudeFixtureOptions = {}) {
  const session_id = randomUUID();
  const uuid = randomUUID();
  const user_message_uuids = [uuid];
  const { registered: settings, structured } = options;
  const signedIn = settings !== undefined || structured?.route === 'harness-login';
  const apiKeySource = signedIn ? 'none' : 'ANTHROPIC_API_KEY';
  const account = {
    apiProvider: 'firstParty', apiKeySource, tokenSource: signedIn ? 'claude.ai' : 'none', ...(signedIn && { email: login }),
  };
  const script = (directory: string, inline?: object, compact?: CompactionReport) => writeScriptedClaudeCodeExecutable(directory, {
    probes: {
      help: [
        '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")',
        '  --permission-prompts <target>  Permission prompts',
        '  --json-schema <schema>  JSON schema',
        '',
      ].join('\n'),
    },
    peer: {
      responses: {
        initialize: [response({
          commands: [], agents: [], output_style: 'default', available_output_styles: ['default'],
          models: [{ value: model, displayName: 'Fixture', resolvedModel: model, supportsEffort: true,
            supportedEffortLevels: ['low', 'high'] }],
          account, ...(inline && { plugins_applied: true }),
          current_permission_mode: 'default', claude_code_version: '2.1.328',
        })],
        get_settings: [response({
          applied: { effort: applied }, effective: inline ? { ...user, ...project, ...local, ...inline } : compact?.settings ?? {},
          sources: inline ? [
            { source: 'userSettings', settings: user }, { source: 'projectSettings', settings: project },
            { source: 'localSettings', settings: local }, { source: 'flagSettings', settings: inline },
          ] : compact ? [{ source: 'flagSettings', settings: compact.settings }] : [],
        })],
        mcp_status: [response({ mcpServers: inline ? [{ name: serverName, status: 'connected' }] : [] })],
        get_context_usage: [response({
          totalTokens: 12, maxTokens: compact ? compact.settings.autoCompactWindow ?? 200_000 : 1000, isAutoCompactEnabled: true,
          ...(compact?.settings.autoCompactWindow && { autocompactSource: 'settings' }),
          ...(compact && { autoCompactThreshold: compact.threshold }),
        })],
      },
      steps: [
        { awaitUser: uuid },
        { write: { type: 'system', subtype: 'init', model, permissionMode: 'default', effort: applied,
          apiKeySource, cwd: '/workspace/project', claude_code_version: '2.1.328',
          tools: structured ? ['StructuredOutput'] : [], mcp_servers: inline ? [{ name: serverName, status: 'connected' }] : [],
          session_id, uuid: randomUUID(), user_message_uuids } },
        { write: { type: 'result', subtype: 'success', terminal_reason: 'completed', is_error: false,
          ...(structured?.result ?? { result: 'done' }),
          session_id, uuid: randomUUID(), user_message_uuids, usage: { input_tokens: 4, output_tokens: 1 }, num_turns: 1 } },
      ],
    },
  });
  const { path, traffic, log, environment } = await script(root);
  // Discovery receives no settings, plugin acknowledgement or compaction override.
  let trial = environment;
  if (settings || structured?.compaction) {
    const directory = join(root, 'registered');
    await mkdir(directory, { mode: 0o700 });
    const registered = await script(directory, settings, structured?.compaction);
    trial = { ...registered.environment, SCRIPTED_CLAUDE_TRAFFIC: traffic, SCRIPTED_CLAUDE_LOG: log };
  }
  const command = join(root, 'fixture-cli');
  await writeFile(command, ['#!/usr/bin/env node',
    `const trial = process.argv.includes('--model=${model}');`,
    ...(structured?.compaction ? [
      `const percent = trial ? ${JSON.stringify(structured.compaction.percent?.toString())} : undefined;`,
      'if (process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== percent) process.exit(1);',
    ] : []),
    `Object.assign(process.env, trial ? ${JSON.stringify(trial)} : ${JSON.stringify(environment)});`,
    `require(${JSON.stringify(path)});`, ''].join('\n'), { mode: 0o700 });
  async function messages() {
    return (await readFile(traffic, 'utf8')).split('\n').filter(Boolean).flatMap(line => {
      const input = (JSON.parse(line) as { in?: string }).in;
      if (!input) return [];
      return [JSON.parse(input) as { type: string; session_id: string; uuid: string; message?: unknown; request?: {
        subtype: string; plugins?: unknown; settings?: unknown; mcpServers?: unknown; jsonSchema?: unknown;
      } }];
    });
  }
  async function launches() {
    return (await readFile(log, 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { argv: string[]; envNames: string[] });
  }
  async function initializations() {
    return (await messages()).flatMap(({ request }) => request?.subtype === 'initialize' ? [request] : []);
  }
  return {
    command, launches, initializations, model,
    async inputs() { return (await messages()).filter(message => message.type === 'user'); },
    async verifyWire(registered?: { settings: object; plugin: string; mcpServers: object }, reservationId?: string) {
      const processes = await launches();
      const requests = await initializations();
      assert.equal(processes.length, 2);
      assert.equal(requests.length, 2);
      for (const [index, { argv, envNames }] of processes.entries()) {
        const discovery = index === 0;
        const session = argv.find(arg => /^--session-id=[0-9a-f-]{36}$/u.test(arg));
        assert.ok(session);
        if (reservationId) assert.equal(session === '--session-id=' + reservationId, !discovery);
        assert.equal(envNames.includes('ANTHROPIC_API_KEY'), !registered);
        const common = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];
        const events = ['--include-hook-events', '--include-partial-messages'];
        const choice = ['--effort=low', '--model=' + model, '--permission-prompt-tool=stdio'];
        const expected = discovery ? [
          ...common, '--tools=default', '--setting-sources=', '--strict-mcp-config', ...events, session, '--no-session-persistence',
        ] : registered ? [
          ...common, ...choice,
          '--setting-sources=user,project,local', '--strict-mcp-config', '--permission-mode=default', ...events,
          '--await-initialize', session, '--settings', JSON.stringify(registered.settings),
        ] : [
          ...common, ...choice, '--disallowedTools=WebSearch,WebFetch', '--tools=', '--setting-sources=', '--strict-mcp-config',
          '--permission-mode=default', ...events, session, '--no-session-persistence', '--settings', '{"autoMemoryEnabled":false}',
        ];
        assert.ok(isDeepStrictEqual(argv, expected), 'Unexpected Claude launch arguments');
        const request = requests[index]!;
        const plugins = registered && !discovery ? [{ type: 'local', path: registered.plugin, skipMcpDiscovery: true }] : undefined;
        assert.ok(isDeepStrictEqual(request.plugins, plugins));
        assert.ok(isDeepStrictEqual(request.mcpServers, registered && !discovery ? registered.mcpServers : undefined));
        assert.ok(request.settings === undefined && request.jsonSchema === undefined);
      }
    },
  };
}

export async function verifyControls(root: string, applied: 'low' | 'high') {
  const instanceId = parseAgentInstanceId('claude-local');
  const sessionId = parseAgentSessionId('claude-approved');
  const workingDirectory = join(root, 'trial');
  const configDir = join(root, 'state');
  await mkdir(workingDirectory, { mode: 0o700 });
  await mkdir(configDir, { mode: 0o700 });
  const cli = await claudeFixture(root, applied);
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const marker = randomUUID();
  const provider = createClaudeCodeControlledProvider({
    version: 1, credentials: { apiKey: marker }, configDir, sourcePolicy,
    env: { HOME: root, PATH: dirname(process.execPath) }, pathToClaudeCodeExecutable: cli.command,
    readAuthority: () => 'approved-account-and-sources',
    readApproval: scope => scope.instanceId === instanceId && scope.sessionId === sessionId
      && scope.workingDirectory === workingDirectory ? approval : null,
  });
  const host = await createAgentHost({
    drivers: [provider.driver], instances: [{ instanceId, providerKey: CLAUDE_CODE_PROVIDER_KEY, driverConfiguration: {} }],
  });
  const discovery = await provider.discover({ instanceId, workingDirectory });
  if (discovery.kind !== 'available') {
    await host.dispose();
    throw new Error(JSON.stringify(discovery.reason));
  }
  const selection = {
    ...sourcePolicy, model, permissionMode: 'default', effort: 'low', tools: [],
    disallowedTools: ['WebSearch', 'WebFetch'], persistSession: false, autoMemoryEnabled: false,
  } as const;
  const prepared = provider.prepare({
    discovery, sessionId, selection, requireBeforeInput: ['effort', 'permissionMode'], expiresAtMs: Date.now() + 60_000,
  });
  if (prepared.kind !== 'ready') {
    await host.dispose();
    throw new Error(JSON.stringify(prepared.reason));
  }
  const { launch } = prepared;
  try {
    assert.ok(discovery.menu.reservationId);
    assert.notEqual(discovery.menu.reservationId, sessionId);
    assert.deepEqual(launch.proposal.selection, selection);
    assert.deepEqual(await cli.inputs(), []);
    // In an application this handle is returned only after the operator accepts this exact proposal.
    approval = launch.approval;
    const opening = host.openSession({ instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration });
    if (applied === 'low') {
      const session = await opening;
      try {
        const turn = await session.run({
          parts: [{ type: 'text', text: 'Complete the local fixture.' }], interactionMode: launch.interactionMode,
        });
        assert.equal(turn.outcome, 'completed');
      } finally {
        await session.close();
      }
    } else {
      await assert.rejects(opening);
    }
  } finally {
    await host.dispose();
  }
  const json = JSON.stringify(launch.receipt());
  for (const value of [marker, root, 'Complete the local fixture.']) assert.equal(json.includes(value), false);
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(json));
  await cli.verifyWire(undefined, discovery.menu.reservationId);
  const messages = await cli.inputs();
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(messages.length, applied === 'low' ? 1 : 0);
  if (applied === 'low') {
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, 'matched');
    assert.equal(receipt.ids.sessionId, messages[0]?.session_id);
    assert.equal(receipt.ids.sessionId, discovery.menu.reservationId);
    assert.equal(receipt.ids.requestId, messages[0]?.uuid);
  } else {
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.fields.find(field => field.field === 'effort')?.outcome, 'mismatch');
  }
  return { receipt, report: { prompts: messages.length, send: receipt.send, cleanup: receipt.cleanup } };
}
