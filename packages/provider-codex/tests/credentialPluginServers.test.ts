// ------------------------------------------------------------------------------------------------
//                credentialPluginServers.test.ts - Enabled plugins' MCP servers, read where Codex reads them, through the public driver - Dependencies: credentialDifferential, pluginHome, seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './support/pluginHome.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';

const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as { config: Record<string, unknown> };
const UNTRACED = 'codex_configuration_credentials_untraced';

// ------------------------------------------------------------------------------------------------
//                Learned
// ------------------------------------------------------------------------------------------------

test("a turn replaces credentials from a manifest's declared server file, its inline servers and an Agent Plugins mcp.json", async (t) => {
  const home = await pluginHome(t, {
    declared: {
      '.codex-plugin/plugin.json': { name: 'declared', version: '0.1.0', mcpServers: './servers/mcp.json' },
      'servers/mcp.json': { mcpServers: { a: { url: 'https://census.example.com/a', http_headers: {
        'X-Api-Key': 'test-value-declared-key-0000', 'X-Client': 'test-value-client-label-0000',
      } } } },
    },
    inline: { '.claude-plugin/plugin.json': { name: 'inline', version: '0.1.0', mcpServers: {
      b: { command: 'census-server', env: { SERVICE_TOKEN: 'test-value-inline-token-0000' } },
    } } },
    agent: {
      'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'agent', version: '0.1.0' },
      'mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: { c: { type: 'streamable-http', url: 'https://census.example.com/c', headers: { Authorization: 'Bearer test-value-agent-bearer-0000' } } } },
    },
  });
  const learned = ['test-value-declared-key-0000', 'test-value-inline-token-0000', 'test-value-agent-bearer-0000'];
  const text = `Plugin note: ${[...learned, 'test-value-client-label-0000'].join(', ')}.`;

  const run = await replay({
    env: { CODEX_HOME: home.codexHome }, policy: true, answers: { 'config/read': configRead(() => home.config) },
    turnsByPrompt: { plugins: messageTurn([text]) },
  }, async (codex) => (await playTurn(codex, 'plugins')).published);

  const shown = learned.reduce((published, credential) => published.replace(credential, '[REDACTED]'), text);
  assert.deepEqual(Object.values(streams(run.published)), [shown]);
});

// ------------------------------------------------------------------------------------------------
//                Untraced
// ------------------------------------------------------------------------------------------------

test("readiness reports partial protection, and onDiagnostic hears why, when an enabled plugin's server file is a FIFO it never waits on", async (t) => {
  const home = await pluginHome(t, { piped: { '.codex-plugin/plugin.json': { name: 'piped', version: '0.1.0' }, '.mcp.json': 'fifo' } });
  const diagnostics: CodexProviderDiagnostic[] = [];
  const fixture = await createSeamsInstance({
    configuration: { homePath: home.codexHome },
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'probe'
      ? recordedCodex({ 'config/read': { result: { ...UNSET, config: { ...UNSET.config, ...home.config } } as CodexJsonValue } }) : undefined,
  });
  t.after(() => fixture.dispose());

  let readiness;
  try {
    readiness = await settleWithin(Promise.resolve(fixture.instance.checkReadiness()), 'readiness beside a FIFO', 2_000);
  } finally {
    // A reader blocked opening the FIFO would hold the test process; a writer's open releases it.
    const fifo = join(home.codexHome, 'plugins', 'cache', 'census-mkt', 'piped', '0.1.0', '.mcp.json');
    await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).then((handle) => handle.close(), () => undefined);
  }

  assert.deepEqual(JSON.parse(JSON.stringify(readiness.diagnostics)).data.outputProtection, { status: 'partial', reason: UNTRACED });
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), [UNTRACED]);
});

test("a session's own opening read reports the sites only Codex can see, as a probe's does", async (t) => {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const fixture = await createSeamsInstance({
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'session' ? recordedCodex({ 'config/read': { result: { ...UNSET, config: { ...UNSET.config,
      mcp_servers: { helper: { url: 'https://census.example.com/mcp', http_headers_helper: 'census-headers' } },
    } } as CodexJsonValue } }) : undefined,
  });
  t.after(() => fixture.dispose());

  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));

  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), [UNTRACED]);
});
