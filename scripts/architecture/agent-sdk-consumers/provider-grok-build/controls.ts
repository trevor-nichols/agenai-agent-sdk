// ------------------------------------------------------------------------------------------------
//                controls.ts - One disposable Grok probe and one fresh Agent Host session
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createAgentHost, createInMemoryAgentSessionStore } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { GROK_BUILD_PROVIDER_KEY, parseGrokBuildControlReceipt, type GrokBuildControlReceipt } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

const model = 'grok-code';
const effort = 'effort-low';
const configOptions = [
  { id: 'model', type: 'select', name: 'Model', options: [{ value: model, name: 'Grok Code' }], currentValue: model },
  { id: 'reasoning_effort', type: 'select', name: 'Effort', options: [{ value: effort, name: 'Low' }], currentValue: effort },
];
const availableModels = [{ modelId: model, name: 'Grok Code', _meta: {
  supportsReasoningEffort: true, reasoningEffort: 'low', reasoningEfforts: [{ id: effort, value: 'low', default: true }],
} }];

export async function grokFixture(
  root: string, auth: string, cwd: string,
  { assigned, dropped, trust }: {
    assigned?: boolean;
    dropped?: boolean;
    trust?: (reply: { result?: unknown; error?: unknown }) => void;
  } = {},
) {
  const binaryPath = join(root, 'grok');
  await writeFile(binaryPath, `#!/bin/sh
case "$*" in
  --version) echo 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]' ;;
  --help) echo '  --permission-mode <MODE>
       Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]' ;;
  'agent --help') echo '   --no-leader' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const opened: string[] = [];
  const closed: string[] = [];
  let resident: string | undefined;
  let pendingUpdate = false;
  const catalog = { currentModelId: model, availableModels };
  const peer = createScriptedGrokBuildProcess({
    initialize: {
      protocolVersion: 1, _meta: { agentVersion: '2.0.31', defaultAuthMethodId: auth },
      authMethods: [{ id: auth, name: 'Test route' }], agentCapabilities: { sessionCapabilities: { close: {} } },
    },
    async onRequest({ method, params }, notify, reverse): Promise<GrokBuildJson | undefined> {
      const input = params as { _meta: { sessionId: string }; sessionId: string };
      switch (method) {
        case 'authenticate': return {};
        case '_x.ai/auth/info': return { methodId: auth, ...(auth === 'cached_token' && { principalId: 'test' }) };
        case '_x.ai/sessions/list':
          return { result: { sessions: resident ? [{
            sessionId: resident, cwd, origin: { kind: 'local' }, resident: true, activity: 'idle',
            modelId: model, reasoningEffort: 'low',
          }] : [] } };
        case 'session/new': {
          const sessionId = assigned ? randomUUID() : input._meta.sessionId;
          opened.push(sessionId);
          if (assigned) {
            resident = sessionId;
            notify('_x.ai/models/update', catalog);
            return { sessionId, configOptions, _meta: {
              currentWorkingDirectory: cwd, 'x.ai/sessionDetail': { sessionId, cwd, currentModelId: model },
            } };
          }
          if (trust && opened.length === 2) {
            trust(await reverse('_x.ai/folder_trust/request', { sessionId, cwd, workspace: cwd, configKinds: ['hooks'] }));
          }
          return { sessionId, configOptions };
        }
        case '_x.ai/session/info': {
          if (pendingUpdate && resident) {
            pendingUpdate = false;
            notify('session/update', { sessionId: resident, update: { sessionUpdate: 'config_option_update', configOptions } });
          }
          return { result: { sessionId: input.sessionId, cwd, context: { toolCallCount: 0 }, turnIndex: 0,
            ...(assigned && { turns: 0, heldPrompts: { state: 'reported', queued: [], received: [] } }),
            model: dropped && opened.length === 2 ? 'changed' : 'sample-low' } };
        }
        case '_x.ai/models/list': return { result: catalog };
        case 'session/set_config_option':
          pendingUpdate = !!assigned;
          return { configOptions };
        case 'session/close':
          closed.push(input.sessionId);
          if (resident === input.sessionId) resident = undefined;
          return assigned ? { _meta: { 'x.ai/closeOutcome': 'closed' } } : {};
        default: return undefined;
      }
    },
    async onPrompt() {
      return { stopReason: 'end_turn', _meta: { usage: {
        inputTokens: 12, outputTokens: 8, totalTokens: 20, cachedReadTokens: 4, cacheCreationTokens: 3,
        reasoningTokens: 2, modelCalls: 1, numTurns: 1, usageIsIncomplete: false,
      } } };
    },
  });
  function verifyAssigned(receipt: GrokBuildControlReceipt, trial: string) {
    assert.equal(opened.length, 2);
    assert.notEqual(opened[0], opened[1]);
    assert.notEqual(opened[1], trial);
    assert.deepEqual(closed, opened);
    assert.equal(peer.terminations.length, 2);
    assert.equal(receipt.ids.sessionId, opened[1]);
    const identity = receipt.fields.find(field => field.field === 'sessionIdentity');
    assert.equal(identity?.selected, 'provider-assigned');
    assert.equal(identity?.required, true);
    assert.equal(identity?.outcome, 'matched');
    assert.ok(receipt.observations.some(event => event.kind === 'reported' && event.field === 'sessionIdentity'
      && event.source === '_x.ai/sessions/list' && event.value === 'provider-assigned' && event.timing === 'before_input'));
    assert.ok(!receipt.observations.some(event => event.kind === 'sent' && event.field === 'reservationId'));
    const creates = peer.received.filter(frame => frame.method === 'session/new');
    for (const frame of creates) {
      const params = frame.params as { _meta?: object };
      assert.ok(!Object.hasOwn(params._meta ?? {}, 'sessionId'));
    }
    const prompts = peer.received.filter(frame => frame.method === 'session/prompt');
    assert.equal(prompts.length, 1);
    assert.equal((prompts[0]!.params as { sessionId: string }).sessionId, opened[1]);
    const beforePrompt = peer.received.slice(0, peer.received.indexOf(prompts[0]!));
    const reads = beforePrompt.filter(frame => frame.method === '_x.ai/sessions/list');
    for (const create of creates) {
      const start = beforePrompt.indexOf(create);
      const previousClose = beforePrompt.slice(0, start).findLastIndex(frame => frame.method === 'session/close');
      assert.ok(reads.some(frame => beforePrompt.indexOf(frame) > previousClose && beforePrompt.indexOf(frame) < start));
    }
    assert.ok(reads.filter(frame => beforePrompt.indexOf(frame) > beforePrompt.indexOf(creates[1]!)).length >= 2);
  }
  return { binaryPath, opened, closed, verifyAssigned, ...peer };
}

export async function verifyControls(root: string, scenario: 'matched' | 'changed' | 'assigned') {
  const instanceId = parseAgentInstanceId('grok-local');
  const sessionId = parseAgentSessionId('grok-approved');
  const workingDirectory = join(root, 'trial');
  const homePath = join(root, '.grok');
  await mkdir(workingDirectory);
  await mkdir(homePath);
  const marker = randomUUID();
  const matched = scenario !== 'changed';
  const assigned = scenario === 'assigned';
  const cli = await grokFixture(root, matched ? 'xai.api_key' : 'cached_token', workingDirectory, { dropped: !matched, assigned });
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  const provider = createGrokBuildControlledProvider({
    version: 1, credentials: matched ? { apiKey: marker } : 'harness-login', homePath, env: { HOME: root },
    ...(assigned && { sessionIdentity: 'provider-assigned' }),
    binaryPath: cli.binaryPath, clientInfo: { name: 'example', version: '1.0.0' }, processFactory: cli.processFactory,
    readAuthority: () => 'approved-account-and-sources',
    readApproval: scope => scope.sessionId === sessionId && scope.instanceId === instanceId
      && scope.workingDirectory === workingDirectory ? approval : null,
  });
  const store = createInMemoryAgentSessionStore();
  const host = await createAgentHost({
    store,
    drivers: [provider.driver], instances: [{ instanceId, providerKey: GROK_BUILD_PROVIDER_KEY, driverConfiguration: {} }],
  });
  const selection = assigned ? { sessionIdentity: 'provider-assigned', model, effort } as const
    : { reservationId: randomUUID(), model, effort, permissionMode: 'default' } as const;
  const launch = await (async () => {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    if (discovery.kind !== 'available') throw new Error(JSON.stringify(discovery.reason));
    assert.equal(discovery.menu.sessionIdentity ?? 'reserved', assigned ? 'provider-assigned' : 'reserved');
    assert.deepEqual(cli.closed, cli.opened);
    const prepared = provider.prepare({
      discovery, sessionId, selection,
      requireBeforeInput: [assigned ? 'sessionIdentity' : 'reservationId', 'model', 'samplingModel', 'effort'],
      expiresAtMs: Date.now() + 60_000,
    });
    if (prepared.kind !== 'ready') throw new Error(JSON.stringify(prepared.reason));
    return prepared.launch;
  })().catch(async error => { await host.dispose(); throw error; });
  const text = 'Complete the local fixture.';
  try {
    assert.deepEqual(launch.proposal.selection, selection);
    // Return this exact handle only after the operator consents to the proposal.
    approval = launch.approval;
    const opening = host.openSession({ instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration });
    if (matched) {
      const session = await opening;
      try {
        assert.equal((await store.load(sessionId))?.binding.conversationId, cli.opened[1]);
        assert.equal(launch.receipt().ids.sessionId, cli.opened[1]);
        assert.ok(!cli.received.some(frame => frame.method === 'session/prompt'));
        const result = await session.run({ interactionMode: launch.interactionMode, parts: [{ type: 'text', text }] });
        assert.equal(result.outcome, 'completed');
      } finally { await session.close(); }
    } else await assert.rejects(opening);
  } finally { await host.dispose(); }
  const prompts = cli.received.filter(frame => frame.method === 'session/prompt').length;
  assert.equal(prompts, matched ? 1 : 0);
  assert.equal(cli.terminations.length, 2);
  if (!assigned) assert.equal(cli.opened[1], selection.reservationId);
  assert.notEqual(cli.opened[0], cli.opened[1]);
  assert.deepEqual(cli.closed, cli.opened);
  const json = JSON.stringify(launch.receipt());
  for (const secret of [marker, root, text]) assert.equal(json.includes(secret), false);
  const receipt = parseGrokBuildControlReceipt(JSON.parse(json));
  assert.equal(receipt.cleanup, 'confirmed');
  if (matched) {
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.ids.sessionId, cli.opened[1]);
    if (assigned) cli.verifyAssigned(receipt, sessionId);
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'matched');
  } else assert.equal(receipt.send, 'refused');
  return { receipt, report: { prompts, send: receipt.send, cleanup: receipt.cleanup } };
}
