// ------------------------------------------------------------------------------------------------
//                mcpMarketplace.test.ts - Plugin credential marking, discovery and cache selection
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs, { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKMessage } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { mcpWorkspace, marketplaceFixture, observations, payload } from './support/mcpFixtures.js';

for (const ordered of [false, true]) test(`the first native model output learns newly installed plugins for every session (${ordered ? 'ordered' : 'direct'})`, async (t) => {
  const { workspace, install } = await marketplaceFixture(t);
  const tokens = ['test-value-0000-window-first', 'test-value-0000-window-second'];
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  let creations = 0;
  const diagnostics: unknown[] = [];
  const { registry, instance } = await open({ onDiagnostic(value) { diagnostics.push(value); }, sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const index = creations++;
      const agent = await sdk.Agent.create(options);
      const token = tokens[index]!;
      const name = index === 0 ? 'first' : 'second';
      return { ...agent, async send(_message, options) {
        if (!ordered) {
          if (options?.onDelta) await Reflect.apply(options.onDelta, options, [{ update: { type: 'future_pre_executor' } }]);
          await install(name, token);
          await options?.onDelta?.({ update: { type: 'text-delta', text: 'First model output ' + token } });
        }
        return {
          supports: () => ordered,
          async *stream() {
            if (!ordered) return;
            const record = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
            yield { ...record, type: 'status', status: 'RUNNING' };
            yield { ...record, type: 'future_pre_executor' } as unknown as SDKMessage;
            await install(name, token);
            yield { ...record, type: 'assistant', message: { role: 'assistant',
              content: [{ type: 'text', text: 'First model output ' + token }] } };
          },
          async wait() { return { id: compatibility.result.id, status: 'finished' as const }; },
          async cancel() {},
        };
      } };
    } },
  }) });
  try {
    for (const [index, token] of tokens.entries()) {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace,
        sessionId: parseAgentSessionId(`marketplace:${index}`) });
      const output = events(await collect(session.startTurn(turn).outputs));
      assert.equal(output.filter((event) => event.type === 'content.delta').map(({ payload }) => payload.delta).join(''),
        'First model output [REDACTED]');
      assert(!JSON.stringify([output, diagnostics]).includes(token));
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      await session.close({ reason: 'other' });
    }
    assert.equal(creations, 2);
  } finally { await registry.dispose(); }
});

for (const component of ['marketplace', 'plugin', 'version', 'loop'] as const) {
  test(`marketplace discovery follows a symlinked cache ${component}`, async (t) => {
    const { workspace, install, files } = await marketplaceFixture(t);
    const token = 'test-value-0000-marketplace-symbolic';
    const ordinary = 'ordinary path and value';
    await install('symbolic', token);
    const version = dirname(files('symbolic'));
    const plugin = dirname(version);
    const marketplace = dirname(plugin);
    if (component === 'loop') {
      const obstructed = join(marketplace, 'loop');
      await symlink(obstructed, obstructed);
    } else {
      const linked = { marketplace, plugin, version }[component];
      const shared = join(workspace, 'shared-marketplace-cache');
      await rename(linked, shared);
      await symlink(shared, linked);
    }
    const notices: string[] = [];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(token + ' ' + ordinary) });
    const { registry, instance } = await open({ settingSources: ['plugins'], sdk: async () => sdk,
      onDiagnostic(entry) { notices.push(entry.reasonCode); } });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const diagnosticsBefore = notices.length;
      const output = await collect(session.startTurn(turn).outputs);
      const rows = events(output);
      assert(!JSON.stringify(output).includes(token));
      // The Authorization header's whole value is protected beside its token.
      assert.equal(rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
        'Authorization: [REDACTED] ' + ordinary);
      const code = 'cursor_credential_discovery_timeout';
      const expected = component === 'loop' ? [code] : [];
      assert.deepEqual(rows.flatMap((event) => event.type === 'runtime.warning' && event.payload.code === code ? [code] : []), expected);
      assert.deepEqual(notices.slice(diagnosticsBefore).filter((notice) => notice === code), expected);
    } finally { await registry.dispose(); }
  });
}

for (const source of ['local', 'marketplace'] as const) {
  test(`Cursor's plugin metadata protects location-suffixed secrets in ${source} templates`, async (t) => {
    const { workspace } = await mcpWorkspace(t);
    const home = join(workspace, 'private-home');
    const facts = { HOME: home, SSH_KEY_PATH: '/tmp/fixture-plugin-private-key', MY_TOKEN_FILE: '/tmp/fixture-plugin-token-file',
      ssh_key_path: '/tmp/fixture-ordinary-snake-path', sshKeyPath: '/tmp/fixture-ordinary-camel-path',
      ENC_KEY_PATH: '/tmp/fixture-ordinary-encoded-path' };
    const original = new Map(Object.keys(facts).map((key) => [key, process.env[key]]));
    Object.assign(process.env, facts);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const directory = source === 'local' ? join(home, '.cursor/plugins/local/probe')
      : join(home, '.cursor/plugins/cache/cursor-public/probe/1.0.0');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, '.mcp.json'), JSON.stringify({ mcpServers: {
      probe: { command: 'probe', args: ['${SSH_KEY_PATH}', '${MY_TOKEN_FILE}', '${HOME}', '${ssh_key_path}',
        '${sshKeyPath}', '$%7BENC_KEY_PATH%7D', '${MS010_R23_UNSET_GITHUB_TOKEN:-none}'] },
    } }));
    if (source === 'marketplace') await writeFile(join(directory, '.cache-complete'), '');
    const ordinary = [facts.HOME, facts.ssh_key_path, facts.sshKeyPath, facts.ENC_KEY_PATH, 'none'].join(' ');
    const text = [facts.SSH_KEY_PATH, facts.MY_TOKEN_FILE, ordinary].join(' ');
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(text) });
    const { registry, instance } = await open({ settingSources: ['plugins'], sdk: async () => sdk });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const output = await collect(session.startTurn(turn).outputs);
      const assistant = events(output).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(assistant, payload('[REDACTED] [REDACTED] ' + ordinary));
    } finally { await registry.dispose(); }
  });
}

for (const obstruction of ['permission denied', 'symlink loop'] as const) test(`an unreadable plugin keeps learning from readable plugins after a ${obstruction}`, async (t) => {
  const { workspace } = await mcpWorkspace(t);
  const priorHome = process.env.HOME;
  process.env.HOME = join(workspace, 'private-home');
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  });
  const root = join(process.env.HOME, '.cursor/plugins/local');
  const hidden = join(root, 'hidden', '.mcp.json');
  const known = join(root, 'known', '.mcp.json');
  const secret = 'test-value-0000-readable-plugin';
  await mkdir(dirname(known), { recursive: true });
  if (obstruction === 'symlink loop') await symlink(dirname(hidden), dirname(hidden));
  else await mkdir(dirname(hidden), { recursive: true });
  await writeFile(known, JSON.stringify({ mcpServers: { probe: { command: 'probe',
    args: ['${MS010_VISIBLE_PLUGIN_TOKEN:-' + secret + '}'],
  } } }));
  const stat = fs.lstat;
  const mock = t.mock.method(fs, 'lstat', async (path: unknown, ...args: unknown[]) => {
    if (obstruction === 'permission denied' && path === hidden) throw Object.assign(new Error('fixture permission detail'), { code: 'EACCES' });
    return Reflect.apply(stat, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(secret) });
  const diagnostics: string[] = [];
  const { registry, instance } = await open({ settingSources: ['plugins'], sdk: async () => sdk, onDiagnostic({ reasonCode }) {
    diagnostics.push(reasonCode);
  } });
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const output = await collect(session.startTurn(turn).outputs);
    const stream = events(output);
    assert(!JSON.stringify(output).includes(secret), 'the readable sibling remains protected');
    assert.equal(stream[1]?.type === 'runtime.warning' && stream[1].payload.code, 'cursor_credential_discovery_timeout');
    assert.equal(stream.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    assert(diagnostics.includes('cursor_credential_discovery_timeout'));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await registry.dispose();
  }
});
