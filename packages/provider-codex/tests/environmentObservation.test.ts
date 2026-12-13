// ------------------------------------------------------------------------------------------------
//                environmentObservation.test.ts - Session and instance environment revisions, scopes and invalidation - Dependencies: environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import {
  createEnvironmentSession,
  createInstanceEnvironment,
  referenceTo,
  turnCompleted,
  waitUntil,
} from './support/environmentFixture.js';

const ENVIRONMENT_B = parseAgentEnvironmentId('codex-environment-b');

async function ticks(count = 8): Promise<void> {
  for (let tick = 0; tick < count; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test('protected Codex selection resolves exact native parts, retains revisions on unchanged refresh and revalidates before delegation', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const reference = await fixture.select();
  assert.equal((await fixture.read()).revision, reference.environmentRevision);
  const before = fixture.server.methods().length;
  assert.ok(turnCompleted(await fixture.turn([{ ...reference, arguments: 'Focus on tests.' }])));
  assert.deepEqual(fixture.server.methods().slice(before), ['skills/list', 'skills/list', 'turn/start']);
  assert.deepEqual(fixture.server.request('turn/start')?.params?.input, [
    { type: 'skill', name: 'review', path: `${fixture.harness.workingDirectory}/.agents/skills/review/SKILL.md` },
    { type: 'text', text: 'Focus on tests.' },
  ]);
  assert.equal((await fixture.read()).revision, reference.environmentRevision);
});

test('an unchanged refresh during final Codex loading revalidation preserves selected authority', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const reference = await fixture.select();
  const finalCheck = fixture.server.hold('skills/list', 2);
  const turn = fixture.turn([reference]);
  await finalCheck.reached;
  assert.equal((await fixture.read()).revision, reference.environmentRevision);
  finalCheck.release();
  assert.ok(turnCompleted(await turn));
  assert.equal(fixture.server.turnStarts(), 1);
});

test('native invalidation still retires resolved Codex skills after an identical refresh', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const watch = new AbortController();
  t.after(() => watch.abort());
  const reference = await fixture.select();
  const invalidations = fixture.watch(watch.signal);
  const finalCheck = fixture.server.hold('skills/list', 2);
  const turn = fixture.turn([reference]);
  const rejected = assert.rejects(turn, /selection_changed/u);
  await finalCheck.reached;
  const invalidated = invalidations.next();
  fixture.server.process.push({ method: 'skills/changed', params: {} });
  await invalidated;
  assert.equal((await fixture.read()).revision, reference.environmentRevision);
  finalCheck.release();
  await rejected;
  assert.equal(fixture.server.turnStarts(), 0);

  const restored = await createEnvironmentSession(t);
  const restoredWatch = new AbortController();
  t.after(() => restoredWatch.abort());
  const selected = await restored.select();
  const restoredInvalidations = restored.watch(restoredWatch.signal);
  const next = restoredInvalidations.next();
  await ticks();
  restored.server.process.push({ method: 'skills/changed', params: {} });
  await next;
  assert.equal((await restored.read()).revision, selected.environmentRevision);
  assert.ok(turnCompleted(await restored.turn([selected])));
});

test('a superseded Codex read cannot publish into the replacement observation scope', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const reference = await fixture.select();
  const held = fixture.server.hold('skills/list');
  const lateRead = fixture.read();
  const rejected = assert.rejects(lateRead, /changed_during_read/u);
  await held.reached;
  await assert.rejects(fixture.read(ENVIRONMENT_B), /read_in_progress/u);
  held.release();
  await rejected;
  const replacement = await fixture.read(ENVIRONMENT_B);
  assert.equal(replacement.environmentId, ENVIRONMENT_B);
  assert.equal(replacement.revision, 1);
  await assert.rejects(fixture.turn([reference]), /selection_stale/u);
  assert.equal(fixture.server.turnStarts(), 0);
});

test('session scope replacement reuses healthy Codex execution and retires old content authority', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const reference = await fixture.select();
  const replacement = await fixture.read(ENVIRONMENT_B);
  const fresh = referenceTo(replacement);
  assert.notEqual(fresh.environmentId, reference.environmentId);
  assert.ok(turnCompleted(await fixture.turn([fresh])));
  await assert.rejects(fixture.turn([reference]), /selection_stale/u);
  assert.equal(fixture.server.turnStarts(), 1);
  assert.equal(fixture.harness.spawned.filter((spawn) => spawn.purpose === 'session').length, 1);
});

test('credential-source retirement rejects previously resolved native input', async (t) => {
  let authority = 'codex-environment-authority-a';
  const retired = await createEnvironmentSession(t, { options: { environmentAuthority: () => authority } });
  const reference = await retired.select();
  authority = 'codex-environment-authority-b';
  await assert.rejects(retired.read(), /source_changed/u);
  await assert.rejects(retired.turn([reference]), /source_changed/u);
  assert.equal(retired.server.turnStarts(), 0);

  const signedOut = await createEnvironmentSession(t);
  const selected = await signedOut.select();
  const authentication = signedOut.harness.adapter.authentication;
  if (authentication.kind !== 'supported' || !authentication.signOut) throw new Error('Codex harness-login instances sign out natively.');
  assert.deepEqual(await authentication.signOut({}), { status: 'completed' });
  assert.ok(signedOut.servers.some((server) => server.methods().includes('account/logout')));
  await assert.rejects(signedOut.read());
  await assert.rejects(signedOut.turn([selected]));
  assert.equal(signedOut.server.turnStarts(), 0);
});

test('a changed environmentAuthority retires an instance discovery read in flight', async (t) => {
  let authority = 'codex-environment-authority-a';
  const environment = await createInstanceEnvironment(t, { environmentAuthority: () => authority });
  const held = environment.holdNextSkills();
  const pending = environment.read(ENVIRONMENT_B);
  await waitUntil(() => environment.servers.length === 1);
  await held().reached;
  authority = 'codex-environment-authority-b';
  held().release();
  await assert.rejects(pending, /codex_environment_source_changed/u);
  await waitUntil(() => environment.servers[0]!.process.killed());
});

test('instance discovery reads a fresh snapshot after environmentAuthority changes', async (t) => {
  let authority = 'codex-environment-authority-a';
  const environment = await createInstanceEnvironment(t, { environmentAuthority: () => authority });
  assert.equal((await environment.read(ENVIRONMENT_B)).revision, 1);
  authority = 'codex-environment-authority-b';
  const fresh = await environment.read(ENVIRONMENT_B);
  assert.equal(fresh.environmentId, ENVIRONMENT_B);
  assert.equal(fresh.revision, 1);
  assert.equal(fresh.content.kind, 'available');
  assert.equal(environment.servers.length, 2);
});

test('native invalidation is scoped and clears selections without taking over turn messages', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const watch = new AbortController();
  t.after(() => watch.abort());
  const reference = await fixture.select();
  const invalidations = fixture.watch(watch.signal);
  const waiting = invalidations.next();
  await ticks();
  fixture.server.process.push({ method: 'skills/changed', params: { cwd: '/untrusted', private: 'ignored' } });
  assert.deepEqual(await waiting, { done: false, value: { environmentId: fixture.environmentId, domains: ['content', 'extensions'] } });
  assert.ok(turnCompleted(await fixture.turn([{ type: 'text', text: 'Plain' }])));
  await assert.rejects(fixture.turn([reference]), /selection_unavailable/u);
  assert.equal(fixture.server.turnStarts(), 1);
  watch.abort();
  await assert.rejects(invalidations.next(), { name: 'AbortError' });
});
