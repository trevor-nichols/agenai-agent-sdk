// ------------------------------------------------------------------------------------------------
//                streamFailedPlan.test.ts - A plan turn whose event stream fails while OpenCode runs it: plan mode goes back only once OpenCode ended it (item 7, review 22)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createFailingSse, startupFrames } from './support/failingSse.js';
import { openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build' } };
/** The agent writes and interrupts OpenCode received, in order. */
const order = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|interrupt)$/u.test(String(entry.path)))
  .map((entry) => (String(entry.path).endsWith('/interrupt') ? 'interrupt' : entry.body?.agent));

// The scripted server cannot leave the interrupt unconfirmed here: with the turn's stream replaced it lists no execution
// as active, so OpenCode's own report settles it.
for (const [label, failures] of [['settles', {}]] as const) {
  test(`a plan turn whose event stream fails while OpenCode runs it, when OpenCode's interrupt ${label}, puts plan mode back only once `
    + 'OpenCode ended the turn, after the interrupt', { timeout: 30_000 }, async () => {
    const wire = createFailingSse();
    let first = true;
    // The failing stream is the turn's; the connection made again after the teardown reads OpenCode's own.
    const fetch: typeof globalThis.fetch = (input, init) => {
      const events = new URL(input instanceof Request ? input.url : String(input)).pathname === '/api/event';
      if (!events || !first) return globalThis.fetch(input, init);
      first = false;
      return wire.fetch(input, init);
    };
    const harness = await createOpenCodeAttachHarness({ sessions, events: [openCodeSyntheticTurn([]).slice(0, -1)], ...failures }, { options: { fetch } });
    try {
      const session = await harness.resumeSession();
      const output = session.startTurn(openCodeTurn('Plan it', '1', 'plan')).outputs[Symbol.asyncIterator]();
      assert.equal((await output.next()).value?.kind, 'event');
      await wire.write(startupFrames);
      wire.fail('reset');
      await assert.rejects(async () => { for (let next = await output.next(); !next.done; next = await output.next()) { /* each output */ } },
        { name: 'ProviderTurnUncertaintyError' });
      await session.close({ reason: 'idle' });
      const seen = order(harness.requests());
      assert.deepEqual(seen.slice(0, 3), ['plan', 'interrupt', 'build'], JSON.stringify(seen));
    } finally {
      await harness.dispose();
    }
  });
}
