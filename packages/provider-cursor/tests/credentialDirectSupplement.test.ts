// ------------------------------------------------------------------------------------------------
//                credentialDirectSupplement.test.ts - Isolated shard of the complete credential replay
// ------------------------------------------------------------------------------------------------

import { registerCredentialMatrix } from './support/credentialReplay.js';

registerCredentialMatrix(false, [3, 4, 5, 6, 7, 8, 9, 10]);
