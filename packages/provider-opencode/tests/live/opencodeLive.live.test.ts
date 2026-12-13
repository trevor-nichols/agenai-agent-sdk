// ------------------------------------------------------------------------------------------------
//                opencodeLive.live.test.ts - The installed OpenCode on real models, both routes - Node test
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentAuthenticationProgress } from '@agen-ai/agent-runtime';

import { OPENCODE_RUN_INPUT_CAPABILITY } from '../../src/index.js';
import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';
import { servedModel } from './servedModel.js';
import { apiKey, assertLiveTurn, baseEnvironment, enabled, liveTurn, openInstance, scratch, skipLiveRoute, startOwnServer, withCleanup } from './support.js';

const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const timeout = enabled?.timeoutMs ?? 300_000;
const noKey = apiKey() ? false : 'OPENAI_API_KEY is not in this process\'s environment.';

function versionOf(readiness: { version?: string | null }): string {
  const version = readiness.version ?? '';
  assert.match(version, /^\d+\.\d+\.\d+/u, 'OpenCode reported its version');
  return version;
}

type ReportedAuthentication = { route?: string; connections?: readonly { integrationId: string; type: string }[] };

function authenticationOf(readiness: { diagnostics?: unknown }): ReportedAuthentication | undefined {
  return (readiness.diagnostics as { data?: { authentication?: ReportedAuthentication } } | undefined)?.data?.authentication;
}

function reportAuthentication(t: TestContext, readiness: Parameters<typeof authenticationOf>[0], route: 'provider_env' | 'harness_login') {
  const authentication = authenticationOf(readiness);
  assert.ok(authentication?.route === route, `OpenCode reported authentication ${route}`);
  t.diagnostic(`authentication ${authentication.route}`);
  return authentication;
}

test('spawn, API key: OpenCode reads a file, asks to edit it, edits it, and takes an image when its model does', { skip: skipLiveRoute('api-key') || noKey, timeout }, async (t) => {
  const place = scratch('spawn');
  // The project's own OpenCode configuration, as a member would commit it: edits need approval.
  writeFileSync(join(place.workspace, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', permission: { edit: 'ask' } }));
  writeFileSync(join(place.workspace, 'notes.txt'), 'status: alpha\n');
  const served = servedModel(enabled?.model);
  const opened = await openInstance({ homePath: place.home, env: baseEnvironment(place.home), credentials: { providerEnv: { OPENAI_API_KEY: apiKey()! } } }, served.fetch);
  await withCleanup(async () => {
    const readiness = await opened.instance.checkReadiness();
    t.diagnostic(`opencode ${versionOf(readiness)}`);
    reportAuthentication(t, readiness, 'provider_env');
    const session = await opened.createSession(place.workspace);
    const edit = await liveTurn(session, 'Read notes.txt, then use your edit tool to change "alpha" to "beta" in it. Reply DONE.');
    const kinds = assertLiveTurn(edit);
    await served.report(t, edit);
    t.diagnostic(`items ${kinds.join(',')}; approvals ${edit.events.filter((event) => event.type === 'request.opened').length}`);
    assert.ok(kinds.includes('file_change'), 'OpenCode\'s edit became a file change');
    assert.ok(edit.events.some((event) => event.type === 'request.opened'), 'OpenCode asked before editing');
    assert.match(readFileSync(join(place.workspace, 'notes.txt'), 'utf8'), /beta/u);

    const input = await opened.instance.configuration!.readInputCapability!({ declared: OPENCODE_RUN_INPUT_CAPABILITY });
    if (input.images.kind !== 'supported') {
      t.diagnostic('image turn skipped: OpenCode reports its default model takes no images');
      return;
    }
    const png = join(place.root, 'pixel.png');
    writeFileSync(png, ONE_PIXEL_PNG);
    const image = await liveTurn(session, 'image', [{ type: 'text', text: 'What single color is this image? One word.' },
      { type: 'image', source: { type: 'local_file', path: png, mediaType: 'image/png', byteSize: ONE_PIXEL_PNG.byteLength,
        widthPixels: 1, heightPixels: 1, sha256: createHash('sha256').update(ONE_PIXEL_PNG).digest('hex') } }]);
    const end = image.events.at(-1);
    // OpenCode's default model can change while it runs (it refreshes its model catalog); a session without a chosen
    // model follows it, and an image for a model OpenCode lists without image input never reaches OpenCode.
    if (end?.type === 'turn.completed' && end.payload.error?.code === 'opencode_image_input_unadvertised') {
      assert.ok(!image.events.some((event) => event.type === 'item.started'), 'nothing ran');
      t.diagnostic('image turn refused before OpenCode ran: the session\'s current model lists no image input');
      return;
    }
    assertLiveTurn(image);
    await served.report(t, image);
    t.diagnostic('image turn completed');
  }, () => opened.dispose(), () => place.remove());
});

test('attach: a turn on the application\'s own server, which still answers after the session closes', { skip: skipLiveRoute('api-key') || noKey, timeout }, async (t) => {
  const place = scratch('attach');
  writeFileSync(join(place.workspace, 'README.md'), '# Attach smoke\n');
  const server = await startOwnServer({ cwd: place.workspace, env: { ...baseEnvironment(place.home), OPENAI_API_KEY: apiKey()! } });
  const served = servedModel(enabled?.model);
  const opened = await openInstance({ server: { kind: 'attach', url: server.url, password: server.password } }, served.fetch);
  await withCleanup(async () => {
    const readiness = await opened.instance.checkReadiness();
    t.diagnostic(`opencode ${versionOf(readiness)}`);
    reportAuthentication(t, readiness, 'harness_login');
    const session = await opened.createSession(place.workspace);
    const turn = await liveTurn(session, 'List the files in this directory with your tools, then reply with their names.');
    const kinds = assertLiveTurn(turn);
    await served.report(t, turn);
    t.diagnostic(`items ${kinds.join(',')}`);
    await session.close({ reason: 'idle' });
    assert.equal(await server.info(), 200, 'the attached server outlives the session');
  }, () => opened.dispose(), () => server.stop(), () => place.remove());
});

test('harness login: with no providerEnv, OpenCode finds the key in the environment the application gives it', {
  skip: skipLiveRoute('harness-login') || noKey, timeout }, async (t) => {
  const place = scratch('inherited');
  const served = servedModel(enabled?.model);
  const opened = await openInstance({ credentials: 'harness-login', homePath: place.home,
    env: { ...baseEnvironment(place.home), OPENAI_API_KEY: apiKey()! } }, served.fetch);
  await withCleanup(async () => {
    assertLiveDependentOptions(t, await opened.instance.configuration!.listConfiguration());
    const readiness = await opened.instance.checkReadiness();
    t.diagnostic(`opencode ${versionOf(readiness)}`);
    const authentication = reportAuthentication(t, readiness, 'harness_login');
    assert.ok(authentication?.connections?.some((connection) => connection.integrationId === 'openai' && connection.type === 'environment'));
    const session = await opened.createSession(place.workspace);
    const turn = await liveTurn(session, 'Reply with the single word READY. Do not use any tools.');
    assertLiveTurn(turn);
    await served.report(t, turn);
  }, () => opened.dispose(), () => place.remove());
});

test('harness login: a saved OpenCode account in a throwaway home', {
  skip: skipLiveRoute('harness-login') || (process.env.AGEN_AI_LIVE_SMOKE_OPENCODE_SAVED_ACCOUNT !== '1'
    ? 'Set AGEN_AI_LIVE_SMOKE_OPENCODE_SAVED_ACCOUNT=1: OpenCode would store the key in a throwaway home.'
    : apiKey() ? false : 'OPENAI_API_KEY is not in this process\'s environment: the account this test saves is that key.'), timeout,
}, async () => {
  const place = scratch('account');
  // OpenCode's own configuration names an OpenAI model, so the instance signs in to OpenAI and sign-out removes that account.
  mkdirSync(join(place.home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(place.home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'openai/gpt-6.1-terra' }));
  const server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
  try {
    const authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}`;
    // OpenCode's own `opencode auth login openai --method key` route, called by the test, never by the provider.
    const saved = await fetch(`${server.url}/api/integration/openai/connect/key`, { method: 'POST',
      headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ key: apiKey() }) });
    assert.ok(saved.ok, `OpenCode answered ${saved.status}`);
  } finally {
    await server.stop();
  }
  const opened = await openInstance({ credentials: 'harness-login', homePath: place.home, env: baseEnvironment(place.home) });
  await withCleanup(async () => {
    const state = await opened.instance.authenticationState!.read();
    assert.equal(state.status === 'authenticated' ? state.method : state.status, 'harness_login');
    const session = await opened.createSession(place.workspace);
    assertLiveTurn(await liveTurn(session, 'Reply with the single word READY. Do not use any tools.'));
    const port = opened.instance.adapter.authentication;
    assert.ok(port.kind === 'supported' && port.signOut);
    assert.deepEqual(await port.signOut(), { status: 'completed' }, 'OpenCode removed the account it saved');
    assert.equal((await opened.instance.authenticationState!.read()).status, 'unauthenticated');
  }, () => opened.dispose(), () => place.remove());
});

test('login: OpenCode\'s own OAuth login starts with its authorization URL and is cancelled', { skip: skipLiveRoute('harness-login'), timeout }, async (t) => {
  const place = scratch('login');
  const opened = await openInstance({ credentials: 'harness-login', homePath: place.home, env: baseEnvironment(place.home) });
  await withCleanup(async () => {
    const port = opened.instance.adapter.authentication;
    assert.equal(port.kind, 'supported');
    if (port.kind !== 'supported') return;
    const methods = await port.listMethods!();
    t.diagnostic(`methods ${methods.map((method) => `${method.methodId}(${method.flow})`).join(', ')}`);
    const method = methods.find((candidate) => candidate.methodId === 'openai:chatgpt-browser') ?? methods.find((candidate) => candidate.flow === 'browser');
    assert.ok(method, 'OpenCode lists a browser login');
    const progress: AgentAuthenticationProgress[] = [];
    for await (const output of port.start({ attemptId: 'live:login', flow: 'browser', methodId: method.methodId })) {
      if (output.kind !== 'authentication') continue;
      progress.push(output.progress);
      if (output.progress.status === 'awaiting_user') assert.deepEqual(await port.cancel({ attemptId: 'live:login' }), { status: 'canceled' });
    }
    t.diagnostic(`login ${progress.map((entry) => entry.status).join(' -> ')}`);
    const interaction = progress.find((entry) => entry.status === 'awaiting_user')?.interaction;
    assert.equal(interaction?.kind, 'browser');
    if (interaction?.kind === 'browser') t.diagnostic(`authorization host ${new URL(interaction.url).host}`);
    assert.equal(progress.at(-1)?.status, 'canceled');
    // A fresh home still runs OpenCode's free default model, so only a saved account would carry a label.
    const state = await opened.instance.authenticationState!.read();
    assert.equal(state.accountLabel, undefined, 'the cancelled login saved no account');
  }, () => opened.dispose(), () => place.remove());
});
