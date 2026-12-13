// ------------------------------------------------------------------------------------------------
//                environmentObservationSelection.test.ts - Content-reference resolution and final checks - Dependencies: environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { createEnvironmentSession, referenceTo, reviewSkill, skillsList, turnCompleted } from './support/environmentFixture.js';

const unrelatedError = (workingDirectory: string) => ({ path: `${workingDirectory}/.agents/skills/unrelated/SKILL.md`, message: 'Invalid frontmatter' });

test('a selected Codex skill survives an unrelated discovery error after materialization', async (t) => {
  let includeUnrelatedError = false;
  const fixture = await createEnvironmentSession(t, {
    answer: (request, workingDirectory) => includeUnrelatedError && request.method === 'skills/list'
      ? skillsList(workingDirectory, [reviewSkill(workingDirectory)], [unrelatedError(workingDirectory)]) : undefined,
  });
  const reference = await fixture.select();
  includeUnrelatedError = true;
  assert.ok(turnCompleted(await fixture.turn([reference])));
  const refreshed = await fixture.read();
  assert.ok(refreshed.content.kind === 'available');
  assert.equal(refreshed.content.completeness, 'partial');
  const content = refreshed.content.catalog.content[0]!;
  assert.equal(content.invocation, 'user_only');
  assert.deepEqual(content.registration, { kind: 'known', value: true });
  assert.deepEqual(content.enablement, { kind: 'known', value: true });
  assert.ok(turnCompleted(await fixture.turn([referenceTo(refreshed)])));
  assert.equal(fixture.server.turnStarts(), 2);
});

test('an unrelated discovery error does not mask a changed selected Codex skill row', async (t) => {
  const changedRows: readonly { label: string; skills: (workingDirectory: string) => CodexJsonObject[] }[] = [
    { label: 'missing', skills: () => [] },
    { label: 'disabled', skills: (workingDirectory) => [reviewSkill(workingDirectory, { enabled: false })] },
    { label: 'digest changed', skills: (workingDirectory) => [reviewSkill(workingDirectory, { description: 'Changed.' })] },
    { label: 'duplicate', skills: (workingDirectory) => [reviewSkill(workingDirectory), reviewSkill(workingDirectory)] },
  ];
  for (const changed of changedRows) {
    let changedAfterSelection = false;
    const fixture = await createEnvironmentSession(t, {
      answer: (request, workingDirectory) => changedAfterSelection && request.method === 'skills/list'
        ? skillsList(workingDirectory, changed.skills(workingDirectory), [unrelatedError(workingDirectory)]) : undefined,
    });
    const reference = await fixture.select();
    changedAfterSelection = true;
    await assert.rejects(fixture.turn([reference]), /selection_changed/u, changed.label);
    assert.equal(fixture.server.turnStarts(), 0, changed.label);
  }
});

test('Codex turn mapping preserves text and skill argument order and rejects revoked mappings at its final check', async (t) => {
  const ordered = await createEnvironmentSession(t);
  const reference = await ordered.select();
  assert.ok(turnCompleted(await ordered.turn([
    { type: 'text', text: 'Before' }, { ...reference, arguments: 'Review tests' }, { type: 'text', text: 'After' },
  ])));
  assert.deepEqual(ordered.server.request('turn/start')?.params?.input, [
    { type: 'text', text: 'Before' },
    { type: 'skill', name: 'review', path: `${ordered.harness.workingDirectory}/.agents/skills/review/SKILL.md` },
    { type: 'text', text: 'Review tests' },
    { type: 'text', text: 'After' },
  ]);

  let checks = 0;
  const revoked = await createEnvironmentSession(t, {
    answer: (request, workingDirectory) => request.method === 'skills/list' && ++checks === 3
      ? skillsList(workingDirectory, [reviewSkill(workingDirectory, { enabled: false })]) : undefined,
  });
  const selected = await revoked.select();
  await assert.rejects(revoked.turn([selected]), /selection_changed/u);
  assert.equal(checks, 3);
  assert.equal(revoked.server.turnStarts(), 0);
});

test('Codex unrestricted content-reference text accepts multiline and literal prompt text', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const reference = await fixture.select();
  assert.ok(turnCompleted(await fixture.turn([{ type: 'text', text: 'line one\nline two @ $ `' }, reference])));
  assert.deepEqual(fixture.server.request('turn/start')?.params?.input, [
    { type: 'text', text: 'line one\nline two @ $ `' },
    { type: 'skill', name: 'review', path: `${fixture.harness.workingDirectory}/.agents/skills/review/SKILL.md` },
  ]);
});

test('cross-environment and stale catalog selections fail before any native revalidation', async (t) => {
  for (const changed of [
    { environmentId: parseAgentEnvironmentId('codex-environment-b') },
    { environmentRevision: 999 },
    { contentCatalogRevision: 999 },
    { contentRevision: 999 },
  ]) {
    const fixture = await createEnvironmentSession(t);
    const reference = await fixture.select();
    const sent = fixture.server.methods().length;
    await assert.rejects(fixture.turn([{ ...reference, ...changed }]), /selection_stale/u);
    assert.equal(fixture.server.methods().length, sent);
  }
});

test('a replaced or disabled native registration clears the selected reference before turn delegation', async (t) => {
  let changed = false;
  const fixture = await createEnvironmentSession(t, {
    answer: (request, workingDirectory) => changed && request.method === 'skills/list'
      ? skillsList(workingDirectory, [reviewSkill(workingDirectory, { enabled: false })]) : undefined,
  });
  const reference = await fixture.select();
  changed = true;
  await assert.rejects(fixture.turn([reference]), /selection_changed/u);
  assert.equal(fixture.server.turnStarts(), 0);
  const refreshed = await fixture.read();
  assert.equal(refreshed.revision, reference.environmentRevision + 1);
  assert.ok(refreshed.content.kind === 'available');
  assert.notEqual(refreshed.content.catalog.content[0]?.invocation, 'user_only');
});
