// ------------------------------------------------------------------------------------------------
//                mcpUrlNumbers.test.ts - Every explicit port of each special scheme has a structure-keeping twin
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { sweepPorts } from '../support/mcpUrlPorts.js';

test('every port of each special scheme has a structure-keeping twin, mid-value and at the value\'s start', (t) => {
  assert.equal(sweepPorts(t, Array.from({ length: 65_535 }, (_, index) => index + 1)), 262_140);
});
