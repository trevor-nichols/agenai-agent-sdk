// ------------------------------------------------------------------------------------------------
//                session.ts - Packed Cursor provider through the public agent host
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, type AgentEvent } from '@agen-ai/agent-protocol';
import { CURSOR_PROVIDER_KEY } from '@agen-ai/provider-cursor';
import { createCursorProviderDriver } from '@agen-ai/provider-cursor/node';
import { createScriptedCursorSdk, loadCursorFixture } from '@agen-ai/provider-cursor/testing';

const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agenai-cursor-consumer-')));
for (const name of Object.keys(process.env)) {
  if (name.startsWith('CURSOR_') || name.startsWith('XDG_')) delete process.env[name];
}
Object.assign(process.env, {
  HOME: cwd,
  USERPROFILE: cwd,
  XDG_CACHE_HOME: join(cwd, '.cache'),
  XDG_CONFIG_HOME: join(cwd, '.config'),
  XDG_DATA_HOME: join(cwd, '.local', 'share'),
  XDG_STATE_HOME: join(cwd, '.local', 'state'),
  XDG_RUNTIME_DIR: join(cwd, 'runtime'),
  XDG_CONFIG_DIRS: join(cwd, '.config'),
  XDG_DATA_DIRS: join(cwd, '.local', 'share'),
  CURSOR_DATA_DIR: join(cwd, '.cursor'),
  CURSOR_SANDBOX_POLICY_DIR: join(cwd, '.cursor', 'sandbox-policies'),
});
assert.equal(homedir(), cwd);
const fixture = await loadCursorFixture();
const sdk = createScriptedCursorSdk(fixture, { nativeCatalog: true });
const instanceId = parseAgentInstanceId('cursor-consumer');
const driver = createCursorProviderDriver({ sdk: async () => ({
  ...sdk,
  Cursor: {
    ...sdk.Cursor,
    models: { async list(options) { return (await sdk.Cursor.models.list(options)).filter(({ id }) => id !== 'default'); } },
    auth: {
      async status() { return { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' }; },
      async login() { throw new Error('Unexpected login'); },
      async logout() { throw new Error('Unexpected logout'); },
    },
  },
}) });
const instance = await driver.materialize({ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} });
const approval = instance.capabilities.requests.approval.kind;
await instance.dispose();
const host = await createAgentHost({
  drivers: [driver], instances: [{ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
try {
  const session = await host.openSession({ instanceId, cwd, configuration: {
    model: 'tern-2', 'model-param.fast': 'false',
  } });
  assert.deepEqual(sdk.calls.create[0]?.model, { id: 'tern-2', params: [{ id: 'fast', value: 'false' }] });
  const observed: AgentEvent[] = [];
  const turn = await session.run('Run the scripted Cursor turn.', { onEvent: (event) => { observed.push(event); } });
  assert(observed.some((event) => event.type === 'content.delta' && event.payload.streamKind === 'file_change_output'
    && event.payload.delta.startsWith('--- /dev/null\n')));
  for (const streamKind of ['reasoning_text', 'assistant_text']) {
    assert(observed.some((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind
      && event.providerRefs?.conversationId && event.providerRefs.itemId));
  }
  console.log(JSON.stringify({
    example: 'cursor-native', outcome: turn.outcome, approval,
    items: observed.flatMap((event) => event.type === 'item.completed' ? [event.payload.itemKind] : []),
    commandOutput: observed.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : []).join(''),
    subagents: observed.flatMap((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed' ? [event.payload.node.title] : []),
    inputTokens: session.usage()?.total.counters.inputTokens,
    requests: observed.filter((event) => event.type === 'request.opened').length,
  }));
} finally {
  await host.dispose();
  await rm(cwd, { recursive: true, force: true });
}
