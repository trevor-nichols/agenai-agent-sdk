// ------------------------------------------------------------------------------------------------
//                credentialReplay.test.ts - Differential planting in every recording, every route in every cell (exhaustive lane)
// ------------------------------------------------------------------------------------------------
// The full cross-product the default lane (tests/credentialReplay*.test.ts) takes once per route class in its stream and key
// cells: every route x location x split on each recording's stream text and every route x location on its first content key,
// beside the same sweep, partial pieces and message splits. The recordings are spread over four files.

import { replayRecordings } from '../support/credentialReplay.js';

replayRecordings(0, 'exhaustive');
