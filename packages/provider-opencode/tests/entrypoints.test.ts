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
  process.stdout.write(JSON.stringify({
    root: Object.entries(root), node: Object.keys(node), testing: Object.keys(testing), effects: [...effects],
  }));
`;

test('the built entrypoints load without process, environment or file effects', () => {
  const child = spawnSync(process.execPath, [
    '--input-type=module', '--eval', importEntrypoints, '@agen-ai/provider-opencode',
  ], { cwd: new URL('../', import.meta.url), env: { HOME: process.env.HOME ?? '' }, encoding: 'utf8', timeout: 10_000 });

  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const loaded = JSON.parse(child.stdout);
  assert.deepEqual(loaded.root.map(([name]: [string]) => name).sort(), [
    'OPENCODE_PROVIDER_DESCRIPTION', 'OPENCODE_PROVIDER_KEY', 'OPENCODE_RUN_INPUT_CAPABILITY',
    'OPENCODE_TOKEN_USAGE_CAPABILITY', 'createOpenCodeCapabilities',
  ]);
  assert.deepEqual(loaded.root.find(([name]: [string]) => name === 'OPENCODE_PROVIDER_KEY'), ['OPENCODE_PROVIDER_KEY', 'opencode']);
  assert.deepEqual(loaded.node.sort(), ['OPENCODE_RECORDED_EVENT_RELEASE', 'OpenCodeConfigurationError', 'createOpenCodeProviderDriver']);
  assert.deepEqual(loaded.testing.sort(), [
    'OPENCODE_RECORDED_SESSION_ID', 'OPENCODE_RECORDINGS', 'openCodeRecordingPath', 'readOpenCodeRecording',
    'startScriptedOpenCodeServer', 'writeScriptedOpenCodeExecutable',
  ]);
  assert.deepEqual(loaded.effects, []);
});
