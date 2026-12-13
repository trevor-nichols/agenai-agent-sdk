// ------------------------------------------------------------------------------------------------
//                requireHomeGuard.ts - A test module refuses to load unless homeGuard.mjs runs in its process - Dependencies: homeGuardMarker
// ------------------------------------------------------------------------------------------------

import { requireCodexHomeGuard } from './homeGuardMarker.js';

export { guardedHome } from './homeGuardMarker.js';

requireCodexHomeGuard();
