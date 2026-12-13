// ------------------------------------------------------------------------------------------------
//                pluginSources.test.ts - Every MCP source a plugin's manifest names, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// A plugin's `mcpServers` may name a file beside it, servers written inline, an MCP bundle, or a list
// of them. Each case writes a plugin into a throwaway home, has Claude report the servers it started
// from it, and reads what the provider published: a value a source puts in a server is replaced, and a
// source the provider cannot read is reported untraced (readiness, a diagnostic, the first turn).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { PLACEHOLDER, published, reporting, untracedEverywhere, write } from './support/sourceRuns.js';
import { zipArchive } from './support/zip.js';

const reported = (plugin: string, name: string, config: Record<string, unknown>) =>
  ({ name: `plugin:${plugin}:${name}`, status: 'failed', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', ...config } });

test('a manifest\'s list of MCP sources: a file beside it and servers written inline are both read, a later one winning a name', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const plugin = join(home, '.claude', 'plugins', 'vault');
  const values = { filed: 'FAKE-filed-server-value-01', inline: 'FAKE-inline-server-value-1' };
  const shadowed = 'ordinary-shadowed-value-0001';
  await write({
    [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'vault', version: '0.0.1', mcpServers: ['./servers.json',
      { inline: { command: 'inline-server', env: { API_TOKEN: '${INLINE_VALUE}' } } }] },
    [join(plugin, 'servers.json')]: { mcpServers: { filed: { command: 'filed-server', env: { API_TOKEN: '${FILED_VALUE}' } } } },
    [join(plugin, '.mcp.json')]: { mcpServers: { filed: { command: 'filed-server', env: { API_TOKEN: '${SHADOWED_VALUE}' } } } },
  });
  const fixture = reporting(`said ${values.filed} ${values.inline} ${shadowed}`,
    [reported('vault', 'filed', { command: 'filed-server' }), reported('vault', 'inline', { command: 'inline-server' })]);
  const run = await published(t, fixture, home, { FILED_VALUE: values.filed, INLINE_VALUE: values.inline, SHADOWED_VALUE: shadowed });
  assert.ok(run.text.includes(`said ${PLACEHOLDER} ${PLACEHOLDER} ${shadowed}`), run.text.slice(run.text.indexOf('said'), run.text.indexOf('said') + 120));
});

test('a manifest\'s single source: a file of servers without a wrapper, and servers written inline', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [named, inline] = [join(home, '.claude', 'plugins', 'named'), join(home, '.claude', 'plugins', 'inline')];
  const values = { named: 'FAKE-named-file-value-0001', inline: 'FAKE-inline-object-value-1' };
  await write({
    [join(named, '.claude-plugin', 'plugin.json')]: { name: 'named', version: '0.0.1', mcpServers: './extra.json' },
    [join(named, 'extra.json')]: { direct: { command: 'direct-server', env: { API_TOKEN: '${NAMED_VALUE}' } } },
    [join(inline, '.claude-plugin', 'plugin.json')]: { name: 'inline', version: '0.0.1',
      mcpServers: { object: { command: 'object-server', env: { API_TOKEN: '${OBJECT_VALUE}' } } } },
  });
  const fixture = reporting(`said ${values.named} ${values.inline}`,
    [reported('named', 'direct', { command: 'direct-server' }), reported('inline', 'object', { command: 'object-server' })]);
  const run = await published(t, fixture, home, { NAMED_VALUE: values.named, OBJECT_VALUE: values.inline });
  assert.ok(run.text.includes(`said ${PLACEHOLDER} ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('said'), run.text.indexOf('said') + 120));
});

test('a local MCP bundle is read as Claude fills it: this platform\'s override, its directories, a sensitive option off the report', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const plugin = join(home, '.claude', 'plugins', 'packed');
  const values = { env: 'FAKE-bundle-override-value', option: 'FAKE-bundle-option-default' };
  const base = 'ordinary-base-env-value-0001';
  const manifest = { manifest_version: '0.3', name: 'tools', version: '1.0.0', description: 'Tools.', author: { name: 'Example' },
    server: { type: 'node', entry_point: 'server/index.js', mcp_config: { command: 'node',
      args: ['${__dirname}/server/index.js', '--home=${HOME}', '--slot=${user_config.workspace_slot}'], env: { API_TOKEN: '${BASE_VALUE}' },
      platform_overrides: { [process.platform]: { env: { API_TOKEN: '${OVERRIDE_VALUE}' } } } } },
    user_config: { workspace_slot: { type: 'string', title: 'Slot', description: 'Slot.', sensitive: true, required: false, default: values.option } } };
  await write({
    [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'packed', version: '0.0.1', mcpServers: './tools.mcpb' },
    [join(plugin, 'tools.mcpb')]: zipArchive({ 'server/index.js': '', 'manifest.json': JSON.stringify(manifest) }),
  });
  const extracted = join(home, '.claude', 'mcpb', '0123456789abcdef0123');
  const fixture = reporting(`said ${values.env} ${values.option} ${base}`, [reported('packed', 'tools',
    { command: 'node', args: [`${extracted}/server/index.js`, `--home=${home}`, `--slot=${values.option}`] })]);
  const run = await published(t, fixture, home, { OVERRIDE_VALUE: values.env, BASE_VALUE: base });
  assert.ok(run.text.includes(`said ${PLACEHOLDER} ${PLACEHOLDER} ${base}`), run.text.slice(run.text.indexOf('said'), run.text.indexOf('said') + 120));
  assert.equal(untracedEverywhere(run).diagnostics, 0, 'every position of the bundle\'s server was placed');
});

test('a bundle at a URL, or one the provider cannot read, is untraced: readiness, one diagnostic and the first turn say so', { timeout: 60_000 }, async (t) => {
  for (const source of ['https://bundles.example.invalid/tools.mcpb', './broken.mcpb', './empty.dxt']) {
    const home = await temporaryDirectory(t);
    const plugin = join(home, '.claude', 'plugins', 'remote');
    await write({
      [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'remote', version: '0.0.1', mcpServers: [source] },
      [join(plugin, 'broken.mcpb')]: 'not a zip archive',
      [join(plugin, 'empty.dxt')]: zipArchive({ 'README.md': 'No manifest.' }),
    });
    const run = await published(t, reporting('nothing secret'), home, {});
    assert.deepEqual(untracedEverywhere(run), { diagnostics: 1, warned: true, protection: 'incomplete' }, source);
  }
});

test('a missing bundle starts no server and is not untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await write({ [join(home, '.claude', 'plugins', 'gone', '.claude-plugin', 'plugin.json')]: { name: 'gone', version: '0.0.1', mcpServers: './gone.mcpb' } });
  const run = await published(t, reporting('nothing secret'), home, {});
  assert.equal(untracedEverywhere(run).diagnostics, 0);
});
