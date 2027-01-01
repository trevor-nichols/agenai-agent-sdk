// ------------------------------------------------------------------------------------------------
//                entrypoints.test.ts - Provider import contract - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { fixtureEnvironmentPreload } from './support/fixtureEnvironment.mjs';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';

const importEntrypoints = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';

  const effects = new Set();
  // Simulate an absent optional peer only while importing the entries and reading a report.
  const peer = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@cursor/sdk' || specifier.startsWith('@cursor/sdk/')) {
        effects.add('resolve:' + specifier);
        throw Object.assign(new Error('Optional peer absent'), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return next(specifier, context);
    },
  });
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
  const data = { kind: 'unavailable', reason: 'no_run' };
  const dataBytes = Buffer.byteLength(JSON.stringify(data));
  const selection = root.parseCursorRunSelection({
    category: 'provider_event', source: root.CURSOR_RUN_SELECTION_SOURCE, data, dataBytes,
    originalDataBytes: dataBytes, redacted: true, truncated: false, truncationReason: null,
  });
  const node = await import(name + '/node');
  const testing = await import(name + '/testing');
  peer.deregister();
  process.env = env;
  process.stdout.write(JSON.stringify({
    root: Object.keys(root),
    selection,
    defaults: [root.CURSOR_CONFIGURATION_FIELDS, root.CURSOR_DEFAULT_OPTION, root.CURSOR_DEFAULT_SETTING_SOURCES, root.CURSOR_PROVIDER_KEY],
    node: Object.keys(node), testing: Object.keys(testing), effects: [...effects],
  }));
`;

test('the built entrypoints and selection reader are side-effect free with no SDK installed', () => {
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
      'CURSOR_RUN_SELECTION_SOURCE',
      'createCursorCapabilities',
      'parseCursorControlReceipt',
      'parseCursorRunSelection',
    ],
    selection: { kind: 'unavailable', reason: 'no_run' },
    defaults: [
      { model: 'model', autoReview: 'auto-review', parameterPrefix: 'model-param.' },
      'cursor-default',
      ['project', 'user', 'team', 'mdm', 'plugins'],
      'cursor_sdk',
    ],
    node: ['createCursorControlledProvider', 'createCursorProviderDriver'],
    testing: ['createScriptedCursorSdk', 'loadCursorFixture'],
    effects: [],
  });
});

test('the root declarations resolve without the optional SDK or private workspace packages', () => {
  // Only the root is portable. The separate Node port can refer to the native SDK's types.
  const entry = fileURLToPath(new URL('../dist/index.d.ts', import.meta.url));
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true, noEmit: true, types: [], typeRoots: [],
  };
  const host = ts.createCompilerHost(options);
  const exists = host.fileExists.bind(host);
  host.fileExists = (path) => !path.includes('/node_modules/@cursor/sdk/') && !path.includes('/node_modules/@agenai/') && exists(path);
  const program = ts.createProgram([entry], options, host);
  assert(program.getSourceFile(entry));
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host));
});
