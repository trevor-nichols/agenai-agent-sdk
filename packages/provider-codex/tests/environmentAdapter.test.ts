// ------------------------------------------------------------------------------------------------
//                environmentAdapter.test.ts - Session catalog selection and source retirement - Dependencies: codexHarness, environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import {
  createCodexEnvironmentServer,
  createEnvironmentSession,
  reviewSkill,
  skillsList,
  turnCompleted,
  type CodexEnvironmentServer,
} from './support/environmentFixture.js';

test('Codex session catalog selection delegates the protected native skill in order at the exact CWD', async (t) => {
  const fixture = await createEnvironmentSession(t);
  const snapshot = await fixture.read();
  assert.ok(snapshot.content.kind === 'available');
  assert.equal(snapshot.content.catalog.content[0]!.invocation, 'user_only');
  const reference = await fixture.select();
  const output = await fixture.turn([
    { type: 'text', text: 'Before' }, { ...reference, arguments: 'Check tests' }, { type: 'text', text: 'After' },
  ]);
  assert.ok(turnCompleted(output));
  const workingDirectory = fixture.harness.workingDirectory;
  const start = fixture.server.request('turn/start');
  assert.deepEqual(start?.params?.input, [
    { type: 'text', text: 'Before' }, { type: 'skill', name: 'review', path: `${workingDirectory}/.agents/skills/review/SKILL.md` },
    { type: 'text', text: 'Check tests' }, { type: 'text', text: 'After' },
  ]);
  assert.equal(start?.params?.cwd, workingDirectory);
  assert.equal(fixture.server.request('thread/start')?.params?.cwd, workingDirectory);
});

test('disabled and retired Codex selections cause zero turn delegation', async (t) => {
  let enabled = true;
  const disabled = await createEnvironmentSession(t, {
    answer: (request, workingDirectory) => request.method === 'skills/list'
      ? skillsList(workingDirectory, [reviewSkill(workingDirectory, { enabled })]) : undefined,
  });
  const reference = await disabled.select();
  enabled = false;
  await assert.rejects(disabled.turn([reference]), /selection_changed/u);
  assert.equal(disabled.server.turnStarts(), 0);

  let authority = 'codex-environment-authority-a';
  const retired = await createEnvironmentSession(t, { options: { environmentAuthority: () => authority } });
  await retired.select();
  authority = 'codex-environment-authority-b';
  await assert.rejects(retired.turn([{ type: 'text', text: 'Plain' }]), /source_changed/u);
  assert.equal(retired.server.turnStarts(), 0);
  assert.equal(retired.harness.spawned.filter((spawn) => spawn.purpose === 'session').length, 1);
  assert.equal(retired.server.process.killed(), true);
});

test('Codex environment reads after session close cannot wake a new native runtime', async (t) => {
  const fixture = await createEnvironmentSession(t);
  await fixture.session.close({ reason: 'other' });
  await assert.rejects(fixture.read(), /closed/u);
  assert.equal(fixture.harness.spawned.filter((spawn) => spawn.purpose === 'session').length, 1);
});

test('credential source retirement during initialization prevents native thread creation', async (t) => {
  let authority = 'codex-environment-authority-a';
  let server: CodexEnvironmentServer | undefined;
  const harness = await createCodexTestInstance({
    options: { environmentAuthority: () => authority },
    processes: (spawn) => {
      server = createCodexEnvironmentServer(spawn.cwd, (request) => {
        if (request.method === 'initialize') authority = 'codex-environment-authority-b';
        return undefined;
      });
      return server.process;
    },
  });
  t.after(() => harness.dispose());
  await assert.rejects(Promise.resolve(harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-retiring-session', onBindingCreated() { assert.fail('No thread may be created.'); },
  }))), /source_changed/u);
  assert.deepEqual(server?.methods(), ['initialize', 'initialized', 'config/read', 'configRequirements/read']);
});
