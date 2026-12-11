// ------------------------------------------------------------------------------------------------
//                thrownErrors.test.ts - Every error an instance's ports throw leaves through the credential guard (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeProviderOptions } from '../src/node/index.js';
import { createOpenCodeHarness, openCodeResumableSession, openCodeSelectedConfiguration, openCodeTurn, type OpenCodeHarness } from './support/harness.js';

const KEY = 'sk-test-value-0000-thrown-fake';

type Armed = { now: boolean; policy: boolean; marker: boolean; refused: number };

/** Application callbacks that fail with the instance's key in their error, once armed, as application code may. */
function failing(armed: Armed): OpenCodeProviderOptions {
  const fail = (where: string) => new Error(`${where} failed for ${KEY}`, { cause: new Error(`inner ${KEY}`) });
  return {
    now: () => { if (armed.now) throw fail('clock'); return new Date(); },
    displayPolicy: (value) => { if (armed.policy) { armed.refused += 1; throw fail('policy'); } return value; },
    sessionMarker: {
      write: () => { if (armed.marker) throw fail('marker write'); return {}; },
      check: () => { if (armed.marker) throw fail('marker check'); },
    },
  };
}

/**
 * Each port reachable from the instance where an application callback runs; `session` is opened before the callback fails.
 * A display policy's throw is a refusal of that text (D33), so a port armed on the policy answers rather than failing.
 */
type Port = Readonly<{
  name: string; arm: 'now' | 'policy' | 'marker'; session?: true;
  call: (harness: OpenCodeHarness, session?: AgentProviderSession) => Promise<unknown>;
}>;

const PORTS: readonly Port[] = [
  { name: 'readiness', arm: 'now', call: async (harness) => harness.checkReadiness() },
  { name: 'the configuration catalog', arm: 'policy', call: async (harness) => harness.instance.configuration!.listConfiguration() },
  { name: 'environment discovery', arm: 'policy', async call(harness) {
    const port = harness.instance.environment;
    if (port.kind !== 'read') throw new Error('environment discovery is offered');
    return port.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('thrown'),
      workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration() });
  } },
  { name: 'login methods', arm: 'policy', async call(harness) {
    const port = harness.instance.adapter.authentication;
    if (port.kind !== 'supported') throw new Error('logins are offered');
    return port.listMethods!();
  } },
  { name: 'a session opening', arm: 'marker', call: (harness) => harness.createSession() },
  { name: 'a session resume', arm: 'marker', call: (harness) => harness.resumeSession() },
  { name: 'a session\'s environment', arm: 'policy', session: true, async call(_harness, session) {
    const port = session!.environment;
    if (port.kind !== 'read') throw new Error('the session environment is offered');
    return port.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('thrown-session') });
  } },
  { name: 'a turn', arm: 'now', session: true, async call(_harness, session) {
    for await (const _output of session!.startTurn(openCodeTurn('Work')).outputs) { /* read to its end */ }
  } },
];

for (const port of PORTS) {
  const title = port.arm === 'policy'
    ? `${port.name}: a display policy throwing with the instance's key refuses that text, and the port answers without the key`
    : `${port.name}: an error carrying the instance's key reaches the application with the key replaced, its class and cause kept`;
  test(title, { timeout: 30_000 }, async () => {
      const armed: Armed = { now: false, policy: false, marker: false, refused: 0 };
      const harness = await createOpenCodeHarness({ events: ['native-turn'], sessions: openCodeResumableSession(), credentialValue: KEY },
        { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } }, options: failing(armed) });
      try {
        const session = port.session ? await harness.createSession() : undefined;
        armed[port.arm] = true;
        const [answer, error] = await port.call(harness, session).then((value) => [value, undefined], (caught: unknown) => [undefined, caught]);
        armed[port.arm] = false;
        if (port.arm === 'policy') {
          assert.equal(error, undefined, `${port.name}: a refusal failed the port`);
          assert.ok(armed.refused > 0, `${port.name}: the policy was not asked`);
          assert.ok(!inspect(answer, { depth: 16, showHidden: true }).includes(KEY), `${port.name}: the answer carries the key`);
          return;
        }
        assert.ok(error instanceof Error, `${port.name} failed`);
        assert.ok(!inspect(error, { depth: 16, showHidden: true }).includes(KEY), `${port.name}: the error carries the key`);
        assert.match(inspect(error, { depth: 16 }), /failed for \[REDACTED\]/u, `${port.name}: the error keeps the application's text`);
      } finally {
        armed.now = armed.policy = armed.marker = false;
        await harness.dispose();
      }
    });
}
