// ------------------------------------------------------------------------------------------------
//                credentialBlankValues.test.ts - Every blank value on every route is never protected (exhaustive lane)
// ------------------------------------------------------------------------------------------------
// The full cross-product of the blank-value test in tests/credentialVariableTurns.test.ts (tests/support/blankValues.ts).

import { blankValueTest } from '../support/blankValues.js';

blankValueTest('exhaustive', 'a blank or whitespace-only value is never protected on any route, and a padded one is protected raw and trimmed');
