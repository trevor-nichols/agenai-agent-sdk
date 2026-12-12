// ------------------------------------------------------------------------------------------------
//                credentialInterleaving.test.ts - One block's stream and snapshot, every route in every interleaving
// ------------------------------------------------------------------------------------------------
// The full cross-product of tests/credentialInterleaving.test.ts (tests/support/credentialInterleaving.ts).

import { interleavingTest } from '../support/credentialInterleaving.js';

interleavingTest('exhaustive', 'a key split across one block\'s stream and snapshot is replaced, on every route and in every interleaving');
