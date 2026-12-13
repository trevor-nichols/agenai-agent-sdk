// ------------------------------------------------------------------------------------------------
//                credentialInterleaving.test.ts - One block's stream and snapshot, a key split across them (checklist 6)
// ------------------------------------------------------------------------------------------------
// Every interleaving of a block's stream deltas and its `assistant` frame (tests/support/credentialInterleaving.ts), on each
// route class's routes in turn; every route in every interleaving runs in tests/exhaustive/credentialInterleaving.test.ts.

import { interleavingTest } from './support/credentialInterleaving.js';

interleavingTest('default', 'a key split across one block\'s stream and snapshot is replaced in every interleaving, each route class\'s routes in turn');
