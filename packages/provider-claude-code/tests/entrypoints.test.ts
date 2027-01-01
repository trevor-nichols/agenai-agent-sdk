// ------------------------------------------------------------------------------------------------
//                entrypoints.test.ts - Provider import contract - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const importEntrypoints = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';

  const effects = new Set();
  function record(effect) {
    // The module loader itself reads source files and process state.
    const caller = new Error().stack?.split('\\n')[3] ?? '';
    if (!caller.includes('(node:') && !caller.includes(' at node:')) effects.add(effect);
  }

  const env = process.env;
  process.env = new Proxy(env, {
    get(target, key) {
      record('env:' + String(key));
      return Reflect.get(target, key);
    },
    has(target, key) {
      record('env:' + String(key));
      return Reflect.has(target, key);
    },
    ownKeys(target) {
      record('env:enumerate');
      return Reflect.ownKeys(target);
    },
  });

  function observe(owner, names) {
    for (const name of names) {
      const original = owner[name];
      owner[name] = function (...args) {
        record(name);
        return Reflect.apply(original, this, args);
      };
    }
  }

  observe(childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
  observe(childProcess.ChildProcess.prototype, ['spawn']);
  observe(fs, [
    'open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'createWriteStream',
    'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'copyFile', 'copyFileSync',
  ]);
  observe(fs.promises, ['open', 'readFile', 'writeFile', 'appendFile', 'copyFile']);
  syncBuiltinESMExports();

  const name = process.argv[1];
  const root = await import(name);
  const node = await import(name + '/node');
  const testing = await import(name + '/testing');
  process.env = env;
  // The description's contents are held to a materialized instance in description.test.ts.
  const rootEntries = Object.entries(root).map(([key, value]) => [key, key.endsWith('_PROVIDER_DESCRIPTION') ? typeof value : value]);
  process.stdout.write(JSON.stringify({
    root: rootEntries.sort(), node: Object.keys(node).sort(), testing: Object.keys(testing).sort(), effects: [...effects],
  }));
`;

test('the built entrypoints load without process, environment or file effects', () => {
  const child = spawnSync(process.execPath, [
    '--input-type=module', '--eval', importEntrypoints, '@agen-ai/provider-claude-code',
  ], { cwd: new URL('../', import.meta.url), env: { HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! }, encoding: 'utf8', timeout: 10_000 });

  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    root: [
      ['CLAUDE_CODE_CONFIGURATION_FIELDS', { model: 'model', effort: 'effort', permissionMode: 'permission_mode' }],
      ['CLAUDE_CODE_DEFAULT_OPTION_ID', 'claude-default'],
      ['CLAUDE_CODE_PROVIDER_DESCRIPTION', 'object'],
      ['CLAUDE_CODE_PROVIDER_KEY', 'claude_code'],
      ['createClaudeCodeCapabilities', null],
      ['parseClaudeCodeControlReceipt', null],
    ],
    node: [
      'CLAUDE_AGENT_SDK_RECORDED_RELEASE', 'CLAUDE_CODE_RECORDED_RELEASE',
      'createClaudeCodeControlledProvider', 'createClaudeCodeProviderDriver',
    ],
    testing: [
      'CLAUDE_CODE_FIXTURE_RELEASE', 'SCRIPTED_CLAUDE_STATE_FILE', 'createScriptedClaudeSdk', 'listClaudeCodeFixtures',
      'loadClaudeCodeCliProbes', 'loadClaudeCodeFixture', 'readScriptedClaudeDescendants', 'readScriptedClaudeLog',
      'updateScriptedClaude', 'writeScriptedClaude', 'writeScriptedClaudeCodeExecutable',
    ],
    effects: [],
  });
});
