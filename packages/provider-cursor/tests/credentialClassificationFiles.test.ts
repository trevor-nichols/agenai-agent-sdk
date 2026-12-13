// ------------------------------------------------------------------------------------------------
//                credentialClassificationFiles.test.ts - Generated item 6 and D56 at the project and user MCP files
// ------------------------------------------------------------------------------------------------

import test from 'node:test';
import { generatedSource } from './support/credentialMatrixSources.js';

// Project and user files share one file format and one classification path (fileServers, then
// collectServer); only project discovery differs, and it spawns git for every read. So the user file
// runs every sample, and the project file a fixed subset with every label and claim class; the full
// project set runs in tests/exhaustive. Project discovery has its own tests (mcpFileCredentials,
// mcpDiscoveryReads, mcpLoader).
test('generated item 6 and D56 at project', (t) => generatedSource(t, 'project', { stride: 16 }));
test('generated item 6 and D56 at user', (t) => generatedSource(t, 'user'));
