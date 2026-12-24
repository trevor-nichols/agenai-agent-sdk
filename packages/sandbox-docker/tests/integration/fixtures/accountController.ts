// ------------------------------------------------------------------------------------------------
//                accountController.ts - Restarted application holding a live account writer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createDockerAccountStore } from '@agen-ai/sandbox-docker/node';
import { holdGuest, identity } from '../support/accountGuest.js';
import { sandboxRequest } from '../support/common.js';

const [configuration, reference] = process.argv.slice(2);
const store = createDockerAccountStore(JSON.parse(configuration));
await store.withLease(reference, 'work', sandboxRequest({ executionTimeoutMs: 180_000 }), async ({ sandbox, verifyIdentity }) => {
  verifyIdentity(identity);
  await holdGuest(sandbox, 'rotated', true);
  assert(process.send);
  process.send(sandbox.recoveryRecord);
  await new Promise((_, reject) => setTimeout(() => reject(new Error('Expected controller termination.')), 90_000));
});
