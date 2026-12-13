// ------------------------------------------------------------------------------------------------
//                configurationReadShared.test.ts - A text read twice is two documents, each its own, as the base reads it
// ------------------------------------------------------------------------------------------------
// One process's reader over a real record and guard, with the instance's parsed documents. A farther project's `.mcp.json` (an
// ancestor of the session's folder, inside the fixture) holds the same bytes as a plugin's: its server, overridden by the nearer
// project's, is still read with its own expansion (a plugin-root reference's default), so the default is learned in the pass and
// in a replay of it, and masked, whether the plugin's file is the same text, one space longer, or evicted between the two reads;
// each read on its own learns both the plugin's root and the default, exactly, and a guard that learned only that read masks both.
// A plugin's MCP and LSP maps whose first entry is named `__proto__` merge as the base merges them: the next entry, `command`, and
// an ordinary sibling are read, all four values by each pass on its own, and nothing throws. Each scenario's every file call, pass, classification and learn is held to the
// base's (observedReads.ts). Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import type { ClaudeCodeLearnedValue } from '../src/node/credentialVariables.js';
import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { expectBase, observeReads } from './support/observedReads.js';
import { judged, learnedAll, observedPlace, observedProcess } from './support/observedProcess.js';

const said = (value: string) => `said ${value} and westward`;
const DEFAULT = 'test-value-0350-project-default';
/** A plugin's and a project's `.mcp.json`: a stdio server whose token is the plugin's root, else a default. */
const servers = JSON.stringify({ mcpServers: { svc: { command: 'vault-mcp', env: { API_TOKEN: `\${CLAUDE_PLUGIN_ROOT:-${DEFAULT}}` } } } });

for (const variant of ['identical', 'one space longer', 'evicted between'] as const) {
  test(`a farther project's server with the same bytes as a plugin's (${variant}) is read with its own expansion: its default learned and masked`, {
    timeout: 30_000 }, async (t) => {
    const root = await temporaryDirectory(t);
    const vault = join(root, 'plugins', 'vault');
    await writeFiles(root, {
      'work/.mcp.json': servers,
      'work/near/.mcp.json': { mcpServers: { svc: { command: 'near-mcp' } } },
      'work/near/README.md': 'The session\'s folder.\n',
      'plugins/vault/.claude-plugin/plugin.json': { name: 'vault' },
      'plugins/vault/.mcp.json': variant === 'one space longer' ? `${servers} ` : servers,
    });
    const place = { ...observedPlace(root), cwd: join(root, 'work', 'near'), plugins: [['vault', vault]] as [string, string][] };
    // Once the inventory has parsed the plugin's servers, as the farther project's file is read (before its parse), the instance
    // takes in enough other texts to evict them.
    const observe = await observeReads(t, root, { settled: ({ call, path }) => {
      if (variant !== 'evicted between' || call !== 'handle.close' || path !== join(root, 'work', '.mcp.json')) return;
      for (let index = 0; index <= 8_192; index += 1) place.parsed.parse(`{"filler":${index}}`);
    } });
    const reader = observedProcess(observe, root);
    // Claude reports the nearer project's server and the plugin's, whose command matches.
    const report = { servers: [{ name: 'svc', status: 'connected', scope: 'project', config: { type: 'stdio', command: 'near-mcp' } },
      { name: 'plugin:vault:svc', status: 'connected', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', command: 'vault-mcp' } }] };
    const read = () => claudeCodeReportedCredentials(report as never, place);
    const passed = await reader.inputs.record.record(read);
    reader.learn(passed);
    await observe.quiet();
    observe.step('a replay of the pass');
    const replayed = (await reader.inputs.record.replay(read)).flat();
    observe.note(`replay learned the default: ${replayed.some((value) => JSON.stringify(value).includes(DEFAULT))}`);
    const masked = reader.guard.redact(said(DEFAULT));
    observe.note(`ordinary output: ${masked}`);
    await expectBase(`shared-identity-${variant.replaceAll(' ', '-')}`, observe.steps);
    assert.equal(masked, said(PLACEHOLDER));
    // The plugin's server expands with its root, the farther project's with the default: each read learns both, exactly.
    for (const [read, values] of [['the pass', passed], ['the replay', replayed]] as const) {
      assert.deepEqual(judged(values, [vault, DEFAULT]), learnedAll([vault, DEFAULT]), read);
    }
  });
}

test('a plugin\'s MCP and LSP maps whose first entry is named __proto__ merge as the base merges them: the next entry and an ordinary sibling are read', {
  timeout: 30_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const demo = join(root, 'plugins', 'demo');
  const [mcpCommand, mcpTool, lspCommand, lspTool] = ['test-value-0361-mcp-command', 'test-value-0362-mcp-ordinary', 'test-value-0363-lsp-command',
    'test-value-0364-lsp-ordinary'];
  // Written as text: the first key is an own `__proto__` entry, as JSON.parse reads it.
  const map = (first: string, command: string, tool: string) =>
    `{"__proto__":{"command":"${first}"},"command":{"command":"command-server","env":{"API_TOKEN":"${command}"}},"tool":{"command":"tool-server","env":{"API_TOKEN":"${tool}"}}}`;
  await writeFiles(root, {
    'work/README.md': 'The session\'s folder.\n',
    'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', lspServers: './lsp.json' },
    'plugins/demo/.mcp.json': `{"mcpServers":${map('proto-server', mcpCommand, mcpTool)}}`,
    'plugins/demo/lsp.json': map('proto-lsp', lspCommand, lspTool),
  });
  const observe = await observeReads(t, root);
  const reader = observedProcess(observe, root);
  const place = { ...observedPlace(root), plugins: [['demo', demo]] as [string, string][] };
  const read = () => claudeCodeReportedCredentials({}, { ...place, beforeStart: true });
  let failure = '';
  const passes: (readonly [string, readonly ClaudeCodeLearnedValue[]])[] = [];
  for (const pass of ['the first pass', 'a second pass, every text read before']) {
    observe.step(pass);
    const values = await reader.inputs.record.record(read).catch((error: unknown) => { failure ||= String(error); return []; });
    reader.learn(values);
    passes.push([pass, values]);
    await observe.quiet();
  }
  observe.note(`failure: ${failure || 'none'}`);
  await expectBase('shared-proto-merge', observe.steps);
  assert.equal(failure, '');
  const expected = [mcpCommand, mcpTool, lspCommand, lspTool];
  for (const [pass, values] of passes) assert.deepEqual(judged(values, expected), learnedAll(expected), pass);
});
