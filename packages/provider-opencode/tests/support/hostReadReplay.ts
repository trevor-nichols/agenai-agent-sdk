// ------------------------------------------------------------------------------------------------
//                hostReadReplay.ts - The 2.2.5 recording's credential replay, spawned and attached, which hostReads.test.ts runs beneath its read spy (item 12)
// ------------------------------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';

import { openCodeConfigurationScene, openCodeGuardAfter } from './configurationScene.js';
import { openCodeHostPaths } from './hostPaths.js';

const scene = openCodeConfigurationScene();
try {
  for (const mode of ['spawn', 'attach'] as const) await openCodeGuardAfter(scene, mode);
} finally {
  scene.dispose();
}
writeFileSync(process.env.AGEN_AI_HOST_READ_ANSWERED!, JSON.stringify([...openCodeHostPaths().reads.keys()].sort()));
