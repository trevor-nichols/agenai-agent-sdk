// ------------------------------------------------------------------------------------------------
//                boundaryRecheck.test.ts - Values built before a refresh leave the instance rechecked; receipts never wait (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { openCodeBuilt, openCodeHoldsFitted, openCodeRecheckBuilt } from '../src/node/fittedPositions.js';
import { guardOpenCodeInstance } from '../src/node/instanceBoundary.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeProviderText } from '../src/node/raw.js';

const TOKEN = 'docs-token-value-0123';

test('a catalog built before a refresh learned a credential is rechecked as it leaves, by position, while a receipt built '
  + 'meanwhile comes back at once', { timeout: 10_000 }, async () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [],
    { refreshWaitMs: 5_000 });
  const read = Promise.withResolvers<void>();
  guard.refreshing(read.promise);
  // Built while the set does not know the token yet: its label shows it, its id is OpenCode's own.
  const catalog = openCodeBuilt({ id: `agent-${TOKEN}`, label: guard.fit(openCodeProviderText(`Docs agent ${TOKEN}`), 200) }, (value) => value);
  const instance = guardOpenCodeInstance({
    instanceId: 'opencode-boundary',
    configuration: { listConfiguration: async () => catalog, resolve: async () => ({ status: 'delivered' }) },
  } as never, guard, (value, name) => (name === 'listConfiguration' ? openCodeRecheckBuilt(value, guard.recheck) : value),
  (value) => openCodeHoldsFitted(value)) as never as {
    configuration: { listConfiguration: () => Promise<typeof catalog>; resolve: () => Promise<unknown> };
  };
  const listed = instance.configuration.listConfiguration();
  const receipt = await Promise.race([instance.configuration.resolve(), delay(1_000).then(() => 'still waiting')]);
  assert.deepEqual(receipt, { status: 'delivered' }, 'a receipt carries no published text and does not wait for the refresh');
  guard.addServerPassword(TOKEN);
  read.resolve();
  assert.deepEqual(await listed, { id: `agent-${TOKEN}`, label: 'Docs agent [REDACTED]' });
  guard.dispose();
});
