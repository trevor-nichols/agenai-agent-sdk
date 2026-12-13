// ------------------------------------------------------------------------------------------------
//                configurationReadPrototype.test.ts - Where the host froze Object.prototype, a cached read is still a fresh parse's
// ------------------------------------------------------------------------------------------------
// The test runner gives this file a process of its own, and the file freezes `Object.prototype` once its imports are loaded, as an
// embedding application may. A plugin's and a farther project's `.mcp.json` hold the same bytes, a `metadata.toString` field among
// them (a name the frozen prototype holds read-only), and the nearer project's file wins the reported name. Through the instance's
// parsed documents and without them alike, the pass before Claude starts, a replay with Claude's report and a later pass with it
// each learn the plugin's root and the farther project's default, exactly, a guard that learned only that read masks both, and no
// file is reported unreadable. Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import type { ClaudeCodeLearnedValue } from '../src/node/credentialVariables.js';
import { claudeCodeFileRecord } from '../src/node/fileAccess.js';
import { ClaudeCodeParsedJson } from '../src/node/parsedJson.js';
import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { judged, learnedAll } from './support/observedProcess.js';

const DEFAULT = 'test-value-0370-project-default';
const servers = JSON.stringify({ metadata: { toString: 'some text' },
  mcpServers: { svc: { command: 'vault-mcp', env: { API_TOKEN: `\${CLAUDE_PLUGIN_ROOT:-${DEFAULT}}` } } } });

test('with Object.prototype frozen, each read through the instance\'s parsed documents learns what the uncached parser does', { timeout: 30_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const vault = join(root, 'plugins', 'vault');
  await writeFiles(root, {
    'work/.mcp.json': servers,
    'work/near/.mcp.json': { mcpServers: { svc: { command: 'near-mcp' } } },
    'work/near/README.md': 'The session\'s folder.\n',
    'plugins/vault/.claude-plugin/plugin.json': { name: 'vault' },
    'plugins/vault/.mcp.json': servers,
  });
  Object.freeze(Object.prototype);
  assert.equal(Reflect.set({}, 'toString', 'assigned'), false, 'an assignment through the frozen prototype is refused');
  const report = { servers: [{ name: 'svc', status: 'connected', scope: 'project', config: { type: 'stdio', command: 'near-mcp' } },
    { name: 'plugin:vault:svc', status: 'connected', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', command: 'vault-mcp' } }] } as never;
  for (const cached of [true, false]) {
    let unreadable = 0;
    const place = { env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(root, 'managed') },
      cwd: join(root, 'work', 'near'), plugins: [['vault', vault]] as [string, string][], onUnreadable: () => { unreadable += 1; },
      ...cached ? { parsed: new ClaudeCodeParsedJson() } : {} };
    const record = claudeCodeFileRecord();
    const reads: (readonly [string, readonly ClaudeCodeLearnedValue[]])[] = [
      ['the pass before Claude starts', await record.record(() => claudeCodeReportedCredentials({}, { ...place, beforeStart: true }))],
      ['a replay with the report', (await record.replay(() => claudeCodeReportedCredentials(report, place))).flat()],
      ['a later pass with the report', await record.record(() => claudeCodeReportedCredentials(report, place))],
    ];
    const reader = cached ? 'cached' : 'uncached';
    for (const [read, values] of reads) assert.deepEqual(judged(values, [vault, DEFAULT]), learnedAll([vault, DEFAULT]), `${reader}: ${read}`);
    assert.equal(unreadable, 0, `${reader}: no file reported unreadable`);
  }
});
