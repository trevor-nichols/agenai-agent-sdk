// ------------------------------------------------------------------------------------------------
//                credentialIdentifiers.test.ts - Login keys, declared values, sign-in identifiers and catalog labels
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentOptions, SDKModel } from '@cursor/sdk';
import { parseAgentCollaborationId } from '@agen-ai/agent-protocol';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import type { CursorSdkModule } from '../src/node/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { fixture, ordinary, injected, transcript, publicText, parity } from './support/credentialTranscript.js';

test('the browser-minted key is guarded by existing and later materialized peers of that store', async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CURSOR_API_KEY = previous; });
  let signedIn = false;
  const sensitive = createScriptedCursorSdk(transcript(injected));
  const twin = 'Q'.repeat(injected.length);
  const control = createScriptedCursorSdk(transcript(twin));
  const before: string[] = [];
  const makeSdk = (script: typeof sensitive): CursorSdkModule => ({
    ...script, getDefaultSdkAuthPath: () => '/cursor-ms010-test-shared/auth.json',
    Cursor: { ...script.Cursor, auth: {
      async login(options) {
        options?.onLoginUrl?.('https://cursor.com/login?challenge=fake');
        signedIn = true;
        return { apiKey: injected, apiKeyExpiresAtMs: Date.now() + 60_000 };
      },
      async status() {
        return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' };
      },
      async logout() { signedIn = false; },
    } },
  });
  const app = await open({ credentials: 'harness-login', sdk: async () => makeSdk(sensitive) });
  t.after(() => app.registry.dispose());
  const peer = await open({ credentials: 'harness-login', sdk: async () => makeSdk(sensitive), displayPolicy(value) { before.push(value); return value; } });
  t.after(() => peer.registry.dispose());

  const auth = app.instance.adapter.authentication;
  if (auth.kind !== 'supported') throw new Error('Missing browser login.');
  const login = await collect(auth.start({ attemptId: 'cursor:test-login', flow: 'browser' }));
  assert.deepEqual(login.map((output) => output.kind === 'authentication' ? output.progress.status : output.kind), ['awaiting_user', 'completed']);
  assert(!JSON.stringify(login).includes(injected));

  const future = await open({ credentials: 'harness-login', sdk: async () => makeSdk(control) });
  t.after(() => future.registry.dispose());
  const run = async (target: typeof peer) => {
    const session = await target.instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    return output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta]
      : event.type === 'runtime.error' ? [event.payload.error.message] : []);
  };
  const observed = await run(peer);
  assert(!JSON.stringify([observed, before]).includes(injected));
  assert.deepEqual(observed, (await run(future)).map((value) => value.replaceAll(twin, '[REDACTED]')));
  // The same stored key remains protected in this new instance's callback and output.
  const subsequent = await open({ credentials: 'harness-login', sdk: async () => makeSdk(sensitive) });
  t.after(() => subsequent.registry.dispose());
  assert.deepEqual(await run(subsequent), observed);
  assert(sensitive.calls.create.every((options) => !Object.hasOwn(options, 'apiKey')));
});

test('only explicitly declared arbitrary MCP values join the credential set', async () => {
  const mcpServers = { docs: { command: 'node', env: { LOG_LEVEL: ordinary, SERVICE_SETTING: injected } } };
  const publicReplay = await publicText(injected, { mcpServers });
  assert.match(publicReplay.assistant, new RegExp(injected, 'u'));
  const protectedReplay = await publicText(injected, { mcpServers, extraSecretValues: [injected] });
  assert.match(protectedReplay.assistant, /before \[REDACTED\] after public-fixture-value/u);
  assert(!parity(protectedReplay, '[REDACTED]').published.includes(injected));
  assert.deepEqual(protectedReplay.native, publicReplay.native);
});

test('OAuth and Cursor sign-in identifiers remain visible while the client secret is guarded', async (t) => {
  const originalBackend = process.env.CURSOR_BACKEND_URL;
  const backend = 'https://identity.example.invalid/dev';
  process.env.CURSOR_BACKEND_URL = backend;
  t.after(() => {
    if (originalBackend === undefined) delete process.env.CURSOR_BACKEND_URL;
    else process.env.CURSOR_BACKEND_URL = originalBackend;
  });
  const loginKeyName = 'dev-gateway';
  const mcpServers = { docs: { url: 'https://mcp.example.invalid/region-a',
    auth: { CLIENT_ID: 'mcp-client-dev', CLIENT_SECRET: injected, scopes: ['documents.read'] },
  } };
  const visible = [backend, loginKeyName, mcpServers.docs.url, mcpServers.docs.auth.CLIENT_ID, ...mcpServers.docs.auth.scopes].join(' ');
  const output = await publicText(`${visible} ${injected}`, { loginKeyName, mcpServers });
  const line = `before ${visible} [REDACTED] after ${ordinary}`;
  assert.equal(output.assistant, line + '\n');
  assert.equal(output.shell, line + '\n');
  assert.equal(output.failure, line);
  assert.deepEqual(output.native.create[0]?.mcpServers, mcpServers);
});

test('catalog publishes and round-trips the raw selector IDs and guards display labels', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const model = `Model / ${injected}`;
  const parameter = `Effort ${injected}`;
  const value = `High ${injected}`;
  const ordinaryModel = 'Cursor model / π';
  const models: SDKModel[] = [
    { id: 'auto', displayName: 'Auto' }, { id: ordinaryModel, displayName: ordinary },
    { id: model, displayName: model, parameters: [{ id: parameter, displayName: parameter, values: [{ value, displayName: value }] }] },
  ];
  const sent: AgentOptions[] = [];
  const { registry, instance } = await open({ extraSecretValues: [injected], sdk: async () => ({
    ...sdk, Cursor: { models: { async list() { return models; } } },
    Agent: { ...sdk.Agent, create(input) { sent.push(input); return sdk.Agent.create(input); } },
  }) });
  try {
    const catalog = await instance.configuration!.listConfiguration();
    const menu = catalog.fields.find(({ key }) => key === 'model');
    if (menu?.fieldKind !== 'single_select') throw new Error('Missing model selector.');
    assert(menu.options.some(({ optionId }) => optionId === ordinaryModel));
    const modelOption = menu.options.find(({ label }) => label === 'Model / [REDACTED]')?.optionId;
    assert.equal(modelOption, model);
    const session = await instance.adapter.createSession({ ...sessionInput, configuration: {
      ...sessionInput.configuration, selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: modelOption } }],
    } });
    if (session.configuration.kind !== 'selectable') throw new Error('Missing model parameters.');
    const sessionCatalog = await session.configuration.listConfiguration();
    const field = sessionCatalog.fields.find(({ key }) => key.startsWith('model-param.'));
    if (field?.fieldKind !== 'single_select') throw new Error('Missing parameters.');
    assert.equal(field.key, `model-param.${parameter}`);
    assert.equal(field.label, 'Effort [REDACTED]');
    const selected = field.options.find(({ label }) => label === 'High [REDACTED]');
    assert.equal(selected?.optionId, value);
    const initial = events(await collect(session.startTurn(turn).outputs));
    const receipt = await session.configuration.applyConfigurationSelection({ selection: {
      key: field.key, expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: value },
    } });
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(sent[0]?.model, { id: model });
    assert.deepEqual(sdk.calls.resume[0]?.options?.model, { id: model, params: [{ id: parameter, value }] });
    const subject = initial.find((event) => event.type === 'collaboration.updated');
    if (session.collaboration.kind !== 'supported' || subject?.type !== 'collaboration.updated') throw new Error('Missing collaboration.');
    const inspection = await session.collaboration.controlCollaboration({ control: {
      action: 'inspect', collaborationId: parseAgentCollaborationId(subject.payload.node.collaborationId),
    } });
    assert(!JSON.stringify(inspection).includes(injected));
  } finally { await registry.dispose(); }
});
