// ------------------------------------------------------------------------------------------------
//                d56FieldRows.ts - Shell rows and short credentials for the D56 field tests
// ------------------------------------------------------------------------------------------------

import type { CursorSdkFixtureRow } from '../../src/testing/index.js';

export const shell = { callId: 'd56-fields-shell', modelCallId: 'd56-fields-model' };
export const delta = (data: string): CursorSdkFixtureRow => ({
  source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data } } },
});
export const shortSecrets = [8, 9, 10, 11, 12].map((length) => 'K81mJ2xzY4qV'.slice(0, length));
