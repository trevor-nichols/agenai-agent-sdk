// ------------------------------------------------------------------------------------------------
//                keyHelperEnvironment.test.ts - The key helper's environment: this process's home, and Node under Electron (review 27 B, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeKeyHelperEnvironment } from '../src/node/keyOpening.js';

test('the helper is given only this process\'s home, and under Electron the switch that runs it as Node', () => {
  assert.deepEqual(openCodeKeyHelperEnvironment({ HOME: '/home/member', PATH: '/usr/bin', NODE_OPTIONS: '--require x' }, { node: '24.0.0' } as never),
    { HOME: '/home/member' });
  assert.deepEqual(openCodeKeyHelperEnvironment({ HOME: '/home/member', ELECTRON_RUN_AS_NODE: '0' }, { node: '22.0.0', electron: '39.0.0' } as never),
    { HOME: '/home/member', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(openCodeKeyHelperEnvironment({}, { node: '24.0.0' } as never), {});
});
