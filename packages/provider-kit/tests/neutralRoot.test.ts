// ------------------------------------------------------------------------------------------------
//                neutralRoot.test.ts - The built root entry loads without Node built-ins
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const RESOLVE_HOOK = `data:text/javascript,${encodeURIComponent([
  "import { isBuiltin } from 'node:module';",
  "export async function resolve(specifier, context, next) {",
  "  if (isBuiltin(specifier)) throw new Error('blocked Node built-in ' + specifier);",
  "  return next(specifier, context);",
  "}",
].join("\n"))}`;
const BLOCK_BUILTINS = `data:text/javascript,${encodeURIComponent(
  `import { register } from 'node:module'; register(${JSON.stringify(RESOLVE_HOOK)});`,
)}`;

function importWithoutBuiltins(specifier: string) {
  return spawnSync(process.execPath, ['--import', BLOCK_BUILTINS, '--input-type=module',
    '--eval', `await import(${JSON.stringify(specifier)}); console.log('imported');`], { encoding: 'utf8', env: {} });
}

test('the built root entry imports with every Node built-in unavailable', () => {
  const blocked = importWithoutBuiltins('node:path');
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /blocked Node built-in node:path/u);
  const imported = importWithoutBuiltins(new URL('../dist/index.js', import.meta.url).href);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), 'imported');
});
