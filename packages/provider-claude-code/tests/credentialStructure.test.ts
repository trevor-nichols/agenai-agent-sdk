// ------------------------------------------------------------------------------------------------
//                credentialStructure.test.ts - The guard rewrites text, never protocol values, the default lane (checklist 6)
// ------------------------------------------------------------------------------------------------
// Short credentials equal to substrings of every kind, status, code and id prefix the provider emits are planted in each
// recording whose published text one can reach (tests/support/protocolStructure.ts); every word in every recording runs
// in tests/exhaustive/credentialStructure.test.ts. The recordings are spread over four files so their replays run in
// parallel processes.

import { STRUCTURE_SHARDS, structureRecordings } from './support/protocolStructure.js';

structureRecordings('default', 0, STRUCTURE_SHARDS);
