// ------------------------------------------------------------------------------------------------
//                session.ts - Packed Cursor provider through the public agent host
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput, AgentProviderOutput, MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import { CURSOR_PROVIDER_KEY, CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import { createCursorProviderDriver, type CursorRun } from '@agen-ai/provider-cursor/node';
import { createScriptedCursorSdk, loadCursorFixture, type CursorFixture } from '@agen-ai/provider-cursor/testing';
import { verifyControls } from './controls.js';

// The proof installs the coordinated archives together. An older JS provider can silently ignore
// credentialDiscovery, so require both exports from that installation before invoking its factory.
const support = { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection };
function withSelectionSupport<T>(root: Partial<typeof support>, factory: () => T): T {
  if (root.CURSOR_RUN_SELECTION_SOURCE !== 'cursor.run_selection.v1' || typeof root.parseCursorRunSelection !== 'function') {
    throw new Error('Unsupported Cursor provider');
  }
  return factory();
}

function readSelection(providerKey: string, output: AgentProviderOutput): CursorRunSelection | undefined {
  if (providerKey !== CURSOR_PROVIDER_KEY || output.kind !== 'event' || output.event.type !== 'turn.completed'
    || output.evidence?.source !== CURSOR_RUN_SELECTION_SOURCE) return undefined;
  try {
    return parseCursorRunSelection(output.evidence);
  } catch {
    return undefined;
  }
}

type Identity = Pick<Extract<CursorRunSelection, { kind: 'reported' }>, 'agentId' | 'runId' | 'requestId'>;

// This example requires the complete native selection, including the optional max-mode flag.
// Never fill in omitted values from the outgoing configuration or the model catalog.
function matches(selection: CursorRunSelection | undefined, expected: Identity): boolean {
  return selection?.kind === 'reported' && selection.source === 'handle_and_result'
    && selection.agentId === expected.agentId && selection.runId === expected.runId && selection.requestId === expected.requestId
    && selection.model.id === 'tern-2' && selection.model.maxMode === false
    && isDeepStrictEqual(selection.model.params, [{ id: 'fast', value: 'false' }]);
}

function synthetic(version: string, name: 'match' | 'conflict' | 'different') {
  const identity = { agentId: `agent-${name}`, runId: `run-${name}`, requestId: `request-${name}` };
  const { agentId, runId: id, requestId } = identity;
  const model = (value: string) => ({ id: 'tern-2', params: [{ id: 'fast', value }], maxMode: false });
  const fixture: CursorFixture = {
    origin: 'synthetic', version, agentId, rows: [],
    result: { id, requestId, status: 'finished', model: model(name === 'match' ? 'false' : 'true') },
  };
  const handle = { agentId, id, requestId, model: model(name === 'different' ? 'true' : 'false') };
  return { identity, fixture, handle };
}

const instanceId = parseAgentInstanceId('cursor-consumer');
const definition = { providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} };

async function run(cwd: string, fixture: CursorFixture, handle?: Pick<CursorRun, 'agentId' | 'id' | 'requestId' | 'model'>) {
  const sdk = createScriptedCursorSdk(fixture, { nativeCatalog: true });
  const driver = withSelectionSupport(support, () => createCursorProviderDriver({
    credentialDiscovery: 'declared-only',
    sdk: async () => ({
      ...sdk,
      Agent: {
        ...sdk.Agent,
        async create(options) {
          const agent = await sdk.Agent.create(options);
          if (!handle) return agent;
          return {
            ...agent,
            async send(message, options) {
              return { ...await agent.send(message, options), ...handle };
            },
          };
        },
      },
      Cursor: {
        ...sdk.Cursor,
        models: { async list(options) { return (await sdk.Cursor.models.list(options)).filter(({ id }) => id !== 'default'); } },
        auth: {
          async status() { return { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' }; },
          async login() { throw new Error('Unexpected login'); },
          async logout() { throw new Error('Unexpected logout'); },
        },
      },
    }),
  }));
  const probe: { owner?: MaterializedAgentProviderInstance } = {};
  const host = await createAgentHost({
    instances: [definition],
    drivers: [{ ...driver, async materialize(input) {
      const owner = await driver.materialize(input);
      probe.owner = owner;
      return owner;
    } }],
  });
  try {
    assert(probe.owner);
    const approval = probe.owner.capabilities.requests.approval.kind;
    const readiness = await probe.owner.checkReadiness();
    // This fixture deliberately excludes the auto model, so opening requires an explicit choice.
    assert.equal(readiness.status, 'unavailable');
    assert.equal(readiness.reason?.code, 'cursor_model_required');
    const { data } = readiness.diagnostics;
    assert(!readiness.diagnostics.truncated && data && typeof data === 'object'
      && 'maskingMode' in data && data.maskingMode === 'declared-only'
      && 'authSource' in data && data.authSource === 'stored_login');
    const session = await host.openSession({ instanceId, cwd, configuration: {
      model: 'tern-2', 'model-param.fast': 'false',
    } });
    assert.deepEqual(sdk.calls.create[0]?.model, { id: 'tern-2', params: [{ id: 'fast', value: 'false' }] });
    const observed: AgentEvent[] = [];
    const terminals: AgentProviderEventOutput[] = [];
    const turn = await session.run('Run the scripted Cursor turn.', {
      onEvent(event) { observed.push(event); },
      onOutput(output) {
        if (output.kind === 'event' && output.event.type === 'turn.completed') terminals.push(output);
      },
    });
    assert.equal(turn.outcome, 'completed');
    assert.equal(terminals.length, 1);
    const [terminal] = terminals;
    assert(terminal?.event.type === 'turn.completed');
    assert.equal(terminal.event.sessionId, session.sessionId);
    assert.equal(terminal.event.turnId, turn.turnId);
    assert.equal(terminal.event.payload.outcome, turn.outcome);
    assert.deepEqual(observed.filter((event) => event.type === 'turn.completed'), [terminal.event]);
    const selection = readSelection(driver.providerKey, terminal);
    return { approval, observed, terminal, selection, outcome: turn.outcome, inputTokens: session.usage()?.total.counters.inputTokens };
  } finally {
    await host.dispose();
    assert.deepEqual(sdk.calls.close, [fixture.agentId]);
  }
}

export async function collectCursorSelection(cwd: string, version: string) {
  const positive = synthetic(version, 'match');
  const { selection, terminal } = await run(cwd, positive.fixture, positive.handle);
  assert(selection?.kind === 'reported' && selection.model.params && terminal.evidence);
  assert(matches(selection, positive.identity));
  return { positive, selection, terminal };
}

async function prove(cwd: string) {
  let legacyFactoryCalls = 0;
  for (const root of [{}, { CURSOR_RUN_SELECTION_SOURCE }, { parseCursorRunSelection }] as const) {
    assert.throws(() => withSelectionSupport(root, () => { legacyFactoryCalls++; }), /Unsupported Cursor provider/u);
  }
  assert.equal(legacyFactoryCalls, 0);

  const fixture = await loadCursorFixture();
  const recorded = await run(cwd, fixture);
  assert.deepEqual(recorded.selection, { kind: 'unavailable', reason: 'missing_identity' });
  assert(fixture.result.requestId);
  const recordedIdentity = { agentId: fixture.agentId, runId: fixture.result.id, requestId: fixture.result.requestId };
  const { observed } = recorded;
  assert(observed.some((event) => event.type === 'content.delta' && event.payload.streamKind === 'file_change_output'
    && event.payload.delta.startsWith('--- /dev/null\n')));
  for (const streamKind of ['reasoning_text', 'assistant_text']) {
    assert(observed.some((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind
      && event.providerRefs?.conversationId && event.providerRefs.itemId));
  }

  const { positive, selection, terminal } = await collectCursorSelection(cwd, fixture.version);
  assert(selection.model.params && terminal.evidence);
  const contradictory = synthetic(fixture.version, 'conflict');
  const conflict = await run(cwd, contradictory.fixture, contradictory.handle);
  assert.deepEqual(conflict.selection, { kind: 'conflict', reason: 'model' });
  const different = synthetic(fixture.version, 'different');
  const mismatch = await run(cwd, different.fixture, different.handle);
  assert(mismatch.selection?.kind === 'reported');
  assert.deepEqual(mismatch.selection.model.params, [{ id: 'fast', value: 'true' }]);

  // Reuse a valid terminal to isolate missing and malformed wrappers from native discrepancies.
  const absent = readSelection(definition.providerKey, { kind: 'event', event: terminal.event });
  const malformed = readSelection(definition.providerKey, { ...terminal, evidence: { ...terminal.evidence, dataBytes: 0 } });
  assert.equal(absent, undefined);
  assert.equal(malformed, undefined);
  assert.equal(readSelection('another-provider', terminal), undefined);
  assert.equal(readSelection(definition.providerKey, { ...terminal, evidence: { ...terminal.evidence, source: 'foreign' } }), undefined);
  for (const key of ['agentId', 'runId', 'requestId'] as const) {
    assert.equal(matches(selection, { ...positive.identity, [key]: 'unrelated' }), false);
  }
  for (const model of [
    { id: 'tern-2', maxMode: false },
    { id: 'tern-2', params: selection.model.params },
    { ...selection.model, params: [] },
    { ...selection.model, params: [...selection.model.params, { id: 'extra', value: 'false' }] },
    { ...selection.model, id: 'different' },
    { ...selection.model, maxMode: true },
  ]) {
    assert.equal(matches({ ...selection, model }, positive.identity), false);
  }

  const items = observed.flatMap((event) => event.type === 'item.completed' ? [event.payload.itemKind] : []);
  const command = observed.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
    ? [event.payload.delta] : []).join('');
  const subagents = observed.flatMap((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed'
    ? [event.payload.node.title] : []);
  return {
    example: 'cursor-native', completed: recorded.outcome === 'completed', approvalUnsupported: recorded.approval === 'unsupported',
    itemsMatched: isDeepStrictEqual(items, ['reasoning', 'assistant_message', 'dynamic_tool_call', 'file_change', 'dynamic_tool_call',
      'reasoning', 'reasoning', 'assistant_message', 'command_execution', 'collaboration_tool_call', 'assistant_message']),
    commandMatched: command === 'cursor-smoke\n', subagentsMatched: isDeepStrictEqual(subagents, ['Confirm fixture color']),
    usageMatched: isDeepStrictEqual(recorded.inputTokens, { kind: 'at_least', value: 35365, reasons: ['coverage_unknown'] }),
    requests: observed.filter((event) => event.type === 'request.opened').length,
    controls: (await verifyControls(cwd, fixture.version)).report,
    legacyFactoryCalls,
    matches: {
      recorded: matches(recorded.selection, recordedIdentity), synthetic: matches(selection, positive.identity),
      conflict: matches(conflict.selection, contradictory.identity), different: matches(mismatch.selection, different.identity),
      absent: matches(absent, positive.identity), malformed: matches(malformed, positive.identity),
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agenai-cursor-consumer-')));
  try {
    for (const name of Object.keys(process.env)) {
      if (/^(?:CURSOR_|XDG_|GROK_BUILD_API_KEY$)/iu.test(name)) delete process.env[name];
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
    console.log(JSON.stringify(await prove(cwd)));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
