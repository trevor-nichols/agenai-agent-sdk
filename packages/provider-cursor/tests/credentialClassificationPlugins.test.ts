// ------------------------------------------------------------------------------------------------
//                credentialClassificationPlugins.test.ts - Generated item 6 and D56 at plugin, marketplace and inline servers
// ------------------------------------------------------------------------------------------------

import test from 'node:test';
import { generatedSource } from './support/credentialMatrixSources.js';

for (const source of ['plugin', 'marketplace', 'inline'] as const) {
  test('generated item 6 and D56 at ' + source, (t) => generatedSource(t, source));
}
