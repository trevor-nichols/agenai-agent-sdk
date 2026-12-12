// ------------------------------------------------------------------------------------------------
//                credentialSourceMatrix.test.ts - Every shape on every credential source (exhaustive lane)
// ------------------------------------------------------------------------------------------------
// The full grid of tests/credentialSourceMatrix*.test.ts: each of the 16 shapes at each source under each of its name kinds
// (tests/support/credentialMatrix.ts).

import { registerMatrix } from '../support/credentialMatrix.js';

registerMatrix('exhaustive');
