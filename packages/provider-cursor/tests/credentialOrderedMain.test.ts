// ------------------------------------------------------------------------------------------------
//                credentialOrderedMain.test.ts - Isolated shard of the complete credential replay
// ------------------------------------------------------------------------------------------------

import { registerCredentialMatrix } from './support/credentialReplay.js';

registerCredentialMatrix(true, [0, 1, 2]);
