// ------------------------------------------------------------------------------------------------
//                environmentDiscovery.test.ts - A working directory's OpenCode inventory, before any session
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, openCodeSelectedConfiguration } from './support/harness.js';

test('the instance reads a working directory\'s skills, agents, commands and MCP servers from OpenCode, before any session', async () => {
  // One live OpenCode at a time: the second read starts only once the first read's server stopped.
  const harness = await createOpenCodeHarness({ events: [] }, { options: { limits: { maxLiveProcesses: 1 } } });
  try {
    const port = harness.instance.environment;
    if (port.kind !== 'read') assert.fail('discovery is offered');
    let started = 0;
    const read = () => port.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('discovery'),
      workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration(), onProviderExecutionStarted: () => { started += 1; } });
    const first = await read();
    const second = await read();
    assert.equal(first.content.kind, 'available');
    if (first.content.kind !== 'available') return;
    assert.equal(first.content.extent, 'workspace_discovery');
    assert.deepEqual(first.content.catalog.content.filter((entry) => entry.name === 'OpenCode' || entry.name === 'Explore')
      .map((entry) => [entry.kind, entry.name]).sort(), [['agent_definition', 'Explore'], ['skill', 'OpenCode']]);
    assert.equal(first.commands.kind, 'available');
    assert.deepEqual([first.revision, second.revision, started], [1, 1, 2]);
    const launches = harness.requests().filter((entry) => entry.kind === 'launch');
    assert.equal(launches.length, 2, 'one OpenCode per read');
    assert.ok(launches.every((launch) => launch.cwd === harness.workspace), 'each runs in the working directory it reads');
    assert.ok(harness.requests().some((entry) => entry.kind === 'request' && entry.path === '/api/skill'));
  } finally {
    await harness.dispose();
  }
});
