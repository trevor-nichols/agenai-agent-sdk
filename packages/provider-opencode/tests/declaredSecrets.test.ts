// ------------------------------------------------------------------------------------------------
//                declaredSecrets.test.ts - Literal secrets the application declares are replaced on every route (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';
import { assertNoCredential } from './support/planting.js';
import { streamedItems } from './support/publishedView.js';

const MCP_TOKEN = 'ghp_test-value-0000-literal-mcp-fake';
const HEADER_KEY = 'test-value-0000-literal-header-fake';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_declared0001', ordinal: 0 };

/** OpenCode echoes both literals, each split across deltas, as an MCP server's or a gateway's error body might. */
const ECHO: readonly OpenCodeRecordedEvent[] = openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: `MCP refused ${MCP_TOKEN.slice(0, 12)}` } } },
  { event: { type: 'session.text.delta', data: { ...message, delta: `${MCP_TOKEN.slice(12)}; gateway refused ${HEADER_KEY.slice(0, 9)}` } } },
  { event: { type: 'session.text.delta', data: { ...message, delta: `${HEADER_KEY.slice(9)}.` } } },
  { event: { type: 'session.text.ended', data: { ...message, text: `MCP refused ${MCP_TOKEN}; gateway refused ${HEADER_KEY}.` } } },
]);
const SHOWN = `MCP refused ${MCP_TOKEN}; gateway refused ${HEADER_KEY}.`;
const REPLACED = 'MCP refused [REDACTED]; gateway refused [REDACTED].';

/**
 * The configuration as written, OpenCode's MCP and provider header examples with literals under names that say nothing of a
 * credential (one that does is a credential at 8 characters, `credentialLiterals.test.ts`), and as OpenCode reports it.
 */
const WRITTEN = { mcp: { github: { type: 'local', command: ['github-mcp-server', 'stdio'], environment: { UPSTREAM_ROUTE: MCP_TOKEN } } },
  provider: { corp: { options: { headers: { 'x-upstream': HEADER_KEY } } } } };
const REPORTED = { mcp: { servers: { github: { type: 'local', command: ['github-mcp-server', 'stdio'], environment: { UPSTREAM_ROUTE: MCP_TOKEN } } } },
  providers: { corp: { settings: {}, headers: { 'x-upstream': HEADER_KEY } } } };

const protectionOf = (readiness: AgentProviderReadiness) => (readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection;

type Route = Readonly<{ name: string; ambient?: true; run: (declared: readonly string[]) => Promise<Readonly<{ texts: readonly string[]; protection: unknown; outputs: unknown }>> }>;

function homeWith(config?: object) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-declared-')));
  const path = join(home, 'opencode.json');
  if (config) writeFileSync(path, JSON.stringify(config));
  return { home, path, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config') } };
}

/** The spawned routes: the configuration reaches OpenCode inline (`OPENCODE_CONFIG_CONTENT`), which it reports with no path. */
const spawned = (credentials: unknown): Route['run'] => async (declared) => {
  const { home, env } = homeWith();
  const harness = await createOpenCodeHarness({ events: [ECHO], config: [{ type: 'document', info: REPORTED }] },
    { driverConfiguration: { credentials, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(WRITTEN) } }, options: { extraSecretValues: declared } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    return { texts: streamedItems(outputs), protection: protectionOf(await harness.checkReadiness()), outputs };
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
};

const ROUTES: readonly Route[] = [
  { name: 'OpenCode\'s own sign-in (harness-login)', run: spawned('harness-login') },
  { name: 'an API key (providerEnv)', run: spawned({ providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY } }) },
  { name: 'an attached server, whose configuration file the provider reads', ambient: true, async run(declared) {
    const { home, path } = homeWith(WRITTEN);
    const harness = await createOpenCodeAttachHarness({ events: [ECHO], config: [{ type: 'document', path, info: REPORTED }] },
      { password: 'attached-test-value-0000-fake', options: { extraSecretValues: declared } });
    try {
      const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
      return { texts: streamedItems(outputs), protection: protectionOf(await harness.instance.checkReadiness()), outputs };
    } finally {
      await harness.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  } },
];

for (const route of ROUTES) {
  test(`on ${route.name}, literal MCP environment and header values the application declares are replaced, and readiness counts them traced`,
    { timeout: 60_000 }, async () => {
      const declared = await route.run([MCP_TOKEN, HEADER_KEY]);
      assert.deepEqual(declared.texts, [REPLACED]);
      for (const secret of [MCP_TOKEN, HEADER_KEY]) assertNoCredential('outputs', declared.outputs, secret);
      assert.deepEqual(declared.protection, route.ambient ? expectedOutputProtection('ambient_credentials_untraced') : expectedOutputProtection());
    });

  test(`on ${route.name}, undeclared literals stay OpenCode's text, and readiness says protection also has undeclared literals`,
    { timeout: 60_000 }, async () => {
      const undeclared = await route.run([]);
      assert.deepEqual(undeclared.texts, [SHOWN]);
      const reasons = [...(route.ambient ? ['ambient_credentials_untraced'] : []), 'configuration_values_undeclared'];
      assert.deepEqual(undeclared.protection, expectedOutputProtection(...reasons));
      const partly = await route.run([MCP_TOKEN]);
      assert.deepEqual(partly.texts, [`MCP refused [REDACTED]; gateway refused ${HEADER_KEY}.`]);
      assert.deepEqual(partly.protection, expectedOutputProtection(...reasons));
    });
}

test('extraSecretValues must be a list of strings; the refusal names the option, never a value', () => {
  for (const extraSecretValues of [MCP_TOKEN, [MCP_TOKEN, 7], { value: MCP_TOKEN }]) {
    assert.throws(() => openCodeTestDriver({ extraSecretValues: extraSecretValues as never }), (error: unknown) =>
      error instanceof TypeError && error.message === 'OpenCode extraSecretValues must be a list of strings.' && !error.message.includes(MCP_TOKEN));
  }
});
