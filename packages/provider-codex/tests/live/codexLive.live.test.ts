// ------------------------------------------------------------------------------------------------
//                codexLive.live.test.ts - Real Codex turns on both credential routes (opt-in, paid) - Dependencies: Codex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { CODEX_PROVIDER_DESCRIPTION } from '@agen-ai/provider-codex';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { requireCodexHomeGuard } from '../support/homeGuardMarker.js';

import {
  liveDirectory, liveInstance, openLiveSession, removeAfterDispose, removeOwnSessions, runLiveTurn, sessionFiles, turnSummary, writeRedPng,
} from './liveSupport.js';

const settings = readLiveSmokeSettings(CODEX_PROVIDER_DESCRIPTION.providerKey, {
  apiKeyVariables: CODEX_PROVIDER_DESCRIPTION.authentication.apiKey,
});
const live = settings.enabled ? settings : undefined;
const skipReason = settings.enabled ? undefined : settings.reason;
const apiKey = process.env.OPENAI_API_KEY?.trim();
const routes = live?.credentials ?? 'harness-login';
// Only the owner-approved harness-login route runs outside the guard, as it needs the owner's own Codex login.
if (routes !== 'harness-login') requireCodexHomeGuard();

test('the API-key route completes real turns, compaction and an image turn', {
  skip: !live ? skipReason : routes === 'harness-login' ? 'API-key route not selected' : !apiKey ? 'OPENAI_API_KEY is not set' : false,
  timeout: live?.timeoutMs ? live.timeoutMs * 3 : undefined,
}, async (t) => {
  const started = Date.now();
  const workingDirectory = await liveDirectory('agen-ai-codex-live-');
  const homePath = await liveDirectory('agen-ai-codex-home-');
  const disposeFirst = removeAfterDispose(t, [workingDirectory, homePath]);
  await writeFile(join(workingDirectory, 'notes.md'), '# Notes\nThe greeting is hello.\n');
  const { registry, instance } = await liveInstance(live!, { credentials: { apiKey: apiKey! }, homePath }, 'codex-live-api-key');
  disposeFirst(registry);

  const readiness = await instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual((readiness.diagnostics as { data?: { authentication?: unknown } }).data?.authentication, { route: 'api_key' });
  const session = await openLiveSession(t, instance, workingDirectory,
    { approval_policy: 'never', sandbox_mode: 'workspace-write', ...(live!.model ? { model: live!.model } : {}) }, 'codex-live-api-key-session');
  const write = await runLiveTurn(session, 'codex-live-write', [{ type: 'text',
    text: 'Read notes.md, then create hello.txt in this directory containing exactly the greeting it names. Reply in one short sentence.' }]);
  assert.equal(turnSummary(write).outcome, 'completed');
  assert.ok(turnSummary(write).items.some((kind) => kind === 'file_change' || kind === 'command_execution'));
  assert.ok(turnSummary(write).usageObservations > 0);
  assert.match(await readFile(join(workingDirectory, 'hello.txt'), 'utf8'), /hello/u);

  assert.equal(session.operations.kind, 'supported');
  if (session.operations.kind !== 'supported') return;
  const compaction = await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('codex-live-compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('codex-live-compact'),
  });
  assert.equal(compaction.status, 'completed');

  const imagePath = join(workingDirectory, 'swatch.png');
  await writeRedPng(imagePath);
  const bytes = await readFile(imagePath);
  const image = await runLiveTurn(session, 'codex-live-image', [
    { type: 'text', text: 'What single color fills this image? Answer with one word.' },
    { type: 'image', source: { type: 'local_file', path: imagePath, mediaType: 'image/png', byteSize: (await stat(imagePath)).size,
      widthPixels: 8, heightPixels: 8, sha256: createHash('sha256').update(bytes).digest('hex') } },
  ]);
  assert.equal(turnSummary(image).outcome, 'completed');
  assert.match(turnSummary(image).answer ?? '', /red/iu);
  assert.ok(await session.close({ reason: 'idle' }) === undefined, 'Codex session cleanup completed.');

  const transcript = JSON.stringify([readiness, write, image, compaction]);
  assert.equal(transcript.includes(apiKey!), false);
  assert.equal(existsSync(join(homePath, 'auth.json')), false, 'the ephemeral credential store keeps the key out of CODEX_HOME');
  t.diagnostic(JSON.stringify({
    route: 'api_key', version: readiness.version, write: turnSummary(write), compaction: compaction.status,
    image: turnSummary(image), durationMs: Date.now() - started,
  }));
});

test("the logged-in route completes a real read-only turn with the user's own Codex login", {
  skip: !live ? skipReason : routes === 'api-key' ? 'Logged-in route not selected' : false,
  timeout: live?.timeoutMs,
}, async (t) => {
  const started = Date.now();
  const workingDirectory = await liveDirectory('agen-ai-codex-live-login-');
  const disposeFirst = removeAfterDispose(t, [workingDirectory]);
  await writeFile(join(workingDirectory, 'notes.md'), '# Notes\n');
  const before = await sessionFiles();
  const { registry, instance } = await liveInstance(live!, {}, 'codex-live-harness-login');
  let removal: Promise<string[]> | undefined;
  const removeOwn = () => (removal ??= registry.dispose().then(async (receipt) => {
    const removed = await removeOwnSessions(before, workingDirectory);
    assert.ok(receipt === undefined, 'Codex instance cleanup completed.');
    return removed;
  }));
  disposeFirst(registry, async () => { await removeOwn(); });

  const readiness = await instance.checkReadiness();
  if (readiness.status === 'missing_credentials') {
    t.after(() => t.skip('Codex is not signed in; run `codex login` first.'));
    return;
  }
  assert.equal(readiness.status, 'ready');
  const authentication = (readiness.diagnostics as { data?: { authentication?: { route?: string; accountType?: string } } }).data?.authentication;
  assert.equal(authentication?.route, 'harness_login');
  assert.equal(authentication?.accountType, 'chatgpt');
  const state = await instance.authenticationState!.read();
  assert.equal(state.method, 'harness_login');

  const session = await openLiveSession(t, instance, workingDirectory,
    { approval_policy: 'never', sandbox_mode: 'read-only', ...(live!.model ? { model: live!.model } : {}) }, 'codex-live-login-session');
  const turn = await runLiveTurn(session, 'codex-live-login-turn', [{ type: 'text',
    text: 'Run the shell command `ls` in this directory and reply with the file names only.' }]);
  assert.ok(await session.close({ reason: 'idle' }) === undefined, 'Codex session cleanup completed.');
  const removedSessionFiles = await removeOwn();
  assert.equal(turnSummary(turn).outcome, 'completed');
  assert.ok(turnSummary(turn).items.includes('command_execution'));
  assert.ok(turnSummary(turn).usageObservations > 0);
  assert.equal(/eyJ[A-Za-z0-9_-]{10,}\./u.test(JSON.stringify([readiness, state, turn])), false, 'no token reaches an output');
  t.diagnostic(JSON.stringify({
    route: 'harness_login', version: readiness.version, planLabel: state.planLabel, turn: turnSummary(turn),
    removedSessionFiles, durationMs: Date.now() - started,
  }));
});
