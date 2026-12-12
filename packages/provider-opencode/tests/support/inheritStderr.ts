// ------------------------------------------------------------------------------------------------
//                inheritStderr.ts - An application whose OpenCode inherits its stderr - Node test support
// ------------------------------------------------------------------------------------------------

import { createOpenCodeHarness } from './harness.js';

/** Starts one session whose scripted OpenCode writes `process.argv[2]` to stderr, then stops it. */
const harness = await createOpenCodeHarness({ events: ['native-turn'], stderr: process.argv[2] ?? '' }, { options: { stderr: 'inherit' } });
try {
  await harness.createSession();
} finally {
  await harness.dispose();
}
