// ------------------------------------------------------------------------------------------------
//                environmentInstance.test.ts - Instance environment discovery through the public driver - Dependencies: environmentFixture, publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { rm, symlink } from 'node:fs/promises';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { CODEX_NEWEST_RECORDED_RELEASE } from './support/codexReleases.js';
import { createInstanceEnvironment, waitUntil } from './support/environmentFixture.js';
import { ENTRY_POINTS, lifecyclePeer } from './support/publicLifecycleHarness.js';

const ENVIRONMENT_A = parseAgentEnvironmentId('codex-instance-environment-a');
const ENVIRONMENT_B = parseAgentEnvironmentId('codex-instance-environment-b');

test('Codex instance discovery reads only native catalogs and starts its receipt at skills/list', async (t) => {
  const environment = await createInstanceEnvironment(t);
  const first = await environment.read(ENVIRONMENT_A);
  assert.equal(first.environmentId, ENVIRONMENT_A);
  assert.equal(first.revision, 1);
  assert.equal(first.content.kind, 'available');
  if (first.content.kind !== 'available') throw new Error('Expected content discovery.');
  assert.equal(first.content.catalog.content.length, 1);
  assert.equal(first.content.catalog.content[0]?.invocation, 'unknown');
  assert.equal(first.content.catalog.content[0]?.modelCallability.kind, 'unknown');

  const second = await environment.read(ENVIRONMENT_A);
  assert.equal(second.revision, first.revision);

  assert.deepEqual(environment.harness.spawned.filter((spawn) => spawn.purpose === 'environment').map((spawn) => spawn.cwd),
    [environment.harness.workingDirectory, environment.harness.workingDirectory]);
  const native = ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'skills/list', 'plugin/installed', 'app/installed', 'mcpServerStatus/list'];
  assert.deepEqual(environment.servers.map((server) => server.methods()), [native, native]);
  assert.deepEqual(environment.servers[0]!.request('skills/list')?.params, { cwds: [environment.harness.workingDirectory], forceReload: true });
  assert.ok(environment.servers.every((server) => server.process.killed()));
  assert.equal(environment.port.kind, 'read');
  if (environment.port.kind === 'read') {
    assert.deepEqual(environment.port.domains, ['content', 'extensions', 'integrations']);
    assert.equal('watchEnvironment' in environment.port, false);
  }
});

test('unchanged Codex instance semantics retain revision when only observation time changes', async (t) => {
  let timestamp = '2026-09-08T12:00:00.000Z';
  const environment = await createInstanceEnvironment(t, { now: () => new Date(timestamp) });
  const first = await environment.read(ENVIRONMENT_A);
  timestamp = '2026-09-08T12:05:00.000Z';
  const second = await environment.read(ENVIRONMENT_A);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 1);
  assert.notEqual(
    first.content.kind === 'available' ? first.content.catalog.observedAt : null,
    second.content.kind === 'available' ? second.content.catalog.observedAt : null,
  );
});

test('pre-aborted discovery does not open a client or claim a provider-start receipt', async (t) => {
  const environment = await createInstanceEnvironment(t);
  const controller = new AbortController();
  controller.abort(new Error('caller_cancelled'));
  await assert.rejects(Promise.resolve().then(() => environment.read(ENVIRONMENT_A, {
    signal: controller.signal,
    onProviderExecutionStarted: () => { throw new Error('provider-start receipt must not run'); },
  })), /caller_cancelled/u);
  assert.equal(environment.servers.length, 0);
});

test('one pending instance read is bounded, caller cancellation closes its client, and a new scope clears the old cache', async (t) => {
  const environment = await createInstanceEnvironment(t);
  const held = environment.holdNextSkills();
  const pendingController = new AbortController();
  const pending = environment.read(ENVIRONMENT_A, { signal: pendingController.signal });
  await waitUntil(() => environment.servers.length === 1);
  await held().reached;
  await assert.rejects(environment.read(ENVIRONMENT_B), /codex_environment_read_in_progress/u);
  assert.equal(environment.servers.length, 1);

  pendingController.abort(new Error('caller_cancelled'));
  await assert.rejects(pending, /caller_cancelled/u);
  await waitUntil(() => environment.servers[0]!.process.killed());

  const next = await environment.read(ENVIRONMENT_B);
  assert.equal(next.environmentId, ENVIRONMENT_B);
  assert.equal(next.revision, 1);
  const backToA = await environment.read(ENVIRONMENT_A);
  assert.equal(backToA.environmentId, ENVIRONMENT_A);
  assert.equal(backToA.revision, 1);
});

test('source replacement retires a delayed read before it can publish into a later environment scope', async (t) => {
  const environment = await createInstanceEnvironment(t);
  const held = environment.holdNextSkills();
  const pending = environment.read(ENVIRONMENT_A);
  await waitUntil(() => environment.servers.length === 1);
  await held().reached;
  const authentication = environment.harness.adapter.authentication;
  if (authentication.kind !== 'supported' || !authentication.signOut) throw new Error('Codex harness-login instances sign out natively.');
  assert.deepEqual(await authentication.signOut({}), { status: 'completed' });
  held().release();
  await assert.rejects(pending);
  await waitUntil(() => environment.servers[0]!.process.killed());
  assert.deepEqual(environment.servers[0]!.methods(), ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'skills/list']);

  const current = await environment.read(ENVIRONMENT_B);
  assert.equal(current.environmentId, ENVIRONMENT_B);
  assert.equal(current.revision, 1);
});

test('disposal aborts and waits for the pending native client cleanup', async (t) => {
  const environment = await createInstanceEnvironment(t);
  const held = environment.holdNextSkills();
  const pending = environment.read(ENVIRONMENT_A);
  await waitUntil(() => environment.servers.length === 1);
  await held().reached;
  // Disposal aborts the read as it begins, a turn of the event loop before it ends.
  const aborted = assert.rejects(pending);
  await environment.harness.instance.dispose();
  await aborted;
  assert.equal(environment.servers[0]!.process.killed(), true);
  await assert.rejects(environment.read(ENVIRONMENT_B), /disposed/u);
  assert.equal(environment.servers.length, 1);
});

for (const api of ENTRY_POINTS) {
  test(`${api} instance environment read refuses an existing working directory reached through a symbolic link, before Codex starts`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
    const linked = `${peer.workingDirectory}-link`;
    await symlink(peer.workingDirectory, linked, 'dir');
    t.after(() => rm(linked, { force: true }));
    const port = peer.instance.environment;
    assert.ok(port.kind === 'read' || port.kind === 'read_and_watch');
    const read = (workingDirectory: string) => port.readEnvironment({
      configuration: codexSessionInput({ workingDirectory }).configuration, workingDirectory, environmentId: ENVIRONMENT_A,
      signal: new AbortController().signal,
    });
    const refused = await read(linked).then(() => undefined, (error: unknown) => error);
    const launchedByRefusal = [...peer.launches];
    const canonical = await read(peer.workingDirectory);
    assert.deepEqual({
      refused: refused instanceof Error ? refused.message : refused,
      launchedByRefusal,
      canonicalRevision: canonical.revision,
      canonicalReachedCodex: peer.launches.includes('environment'),
    }, { refused: 'codex_environment_working_directory_invalid', launchedByRefusal: [], canonicalRevision: 1, canonicalReachedCodex: true });
  });
}