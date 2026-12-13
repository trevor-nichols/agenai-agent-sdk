// ------------------------------------------------------------------------------------------------
//                entrypoints.test.ts - Provider import contract - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fixtureEnvironmentPreload } from './support/fixtureEnvironment.mjs';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';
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
    root: Object.keys(root),
    defaults: [root.CURSOR_CONFIGURATION_FIELDS, root.CURSOR_DEFAULT_OPTION, root.CURSOR_DEFAULT_SETTING_SOURCES, root.CURSOR_PROVIDER_KEY],
    node: Object.keys(node), testing: Object.keys(testing), effects: [...effects],
  }));
`;

test('the built entrypoints load without process, environment or file effects', () => {
  const child = spawnSync(process.execPath, [
    '--import', fixtureEnvironmentPreload, '--input-type=module', '--eval', importEntrypoints, '@agen-ai/provider-cursor',
  ], { cwd: new URL('../', import.meta.url), env: childFixtureEnvironment(), encoding: 'utf8', timeout: 10_000 });

  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    root: [
      'CURSOR_CONFIGURATION_FIELDS',
      'CURSOR_DEFAULT_OPTION',
      'CURSOR_DEFAULT_SETTING_SOURCES',
      'CURSOR_PROVIDER_DESCRIPTION',
      'CURSOR_PROVIDER_KEY',
      'createCursorCapabilities',
    ],
    defaults: [
      { model: 'model', autoReview: 'auto-review', parameterPrefix: 'model-param.' },
      'cursor-default',
      ['project', 'user', 'team', 'mdm', 'plugins'],
      'cursor_sdk',
    ],
    node: ['createCursorProviderDriver'],
    testing: ['createScriptedCursorSdk', 'loadCursorFixture'],
    effects: [],
  });
});
