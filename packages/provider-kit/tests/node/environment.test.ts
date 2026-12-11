// ------------------------------------------------------------------------------------------------
//                environment.test.ts - Inherited login environment and explicit replacement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createHarnessEnvironment } from '../../src/node/index.js';

test('default child environment inherits HOME, XDG_CONFIG_HOME, and HTTPS_PROXY', () => {
  const source = new URL('../../src/node/harness/environment.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { createHarnessEnvironment } from ${JSON.stringify(source)};
    const { HOME, XDG_CONFIG_HOME, HTTPS_PROXY, VENDOR_API_KEY } = createHarnessEnvironment({ credentials: { VENDOR_API_KEY: 'fixture' } });
    process.stdout.write(JSON.stringify({ HOME, XDG_CONFIG_HOME, HTTPS_PROXY, VENDOR_API_KEY }));
  `], {
    env: { HOME: '/fixture/home', XDG_CONFIG_HOME: '/fixture/config', HTTPS_PROXY: 'https://proxy.invalid' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    HOME: '/fixture/home', XDG_CONFIG_HOME: '/fixture/config', HTTPS_PROXY: 'https://proxy.invalid', VENDOR_API_KEY: 'fixture',
  });
});

test('explicit child environment replaces inherited values and only credential variables are overlaid', () => {
  const explicit = { HOME: '/fixture/login', VENDOR_API_KEY: 'old fixture' };
  assert.deepEqual(createHarnessEnvironment({ env: explicit, credentials: { VENDOR_API_KEY: 'new fixture' } }), {
    HOME: '/fixture/login', VENDOR_API_KEY: 'new fixture',
  });
  assert.equal(explicit.VENDOR_API_KEY, 'old fixture');
  assert.deepEqual(createHarnessEnvironment({ env: {} }), {});
});
