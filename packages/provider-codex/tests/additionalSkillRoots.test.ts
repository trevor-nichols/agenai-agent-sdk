// ------------------------------------------------------------------------------------------------
//                additionalSkillRoots.test.ts - Application skill directories through Codex's own extra roots - Dependencies: Codex harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { CodexSessionInput } from '../src/index.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { recordedCodex, sentRequests } from './support/seamsInstance.js';

const methods = (codex: ScriptedCodexProcess) => sentRequests(codex).map(([method]) => method);

test('additional skill roots reach Codex through skills/extraRoots/set and a reloaded skills/list before thread/start', async (t) => {
  const skillRoot = await realpath(await mkdtemp(join(tmpdir(), 'codex-seams-skills-')));
  t.after(() => rm(skillRoot, { recursive: true, force: true }));
  const received: CodexSessionInput[] = [];
  const codex = recordedCodex();
  const harness = await createCodexTestInstance({
    processes: [codex],
    options: { additionalSkillRoots: async (input) => { received.push(input); return [skillRoot]; } },
  });
  t.after(() => harness.dispose());

  const session = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-skill-roots-session' }));
  await session.close({ reason: 'other' });

  assert.deepEqual(sentRequests(codex).map(([method, params]) => method.startsWith('skills/') ? [method, params] : [method]), [
    ['initialize'],
    ['config/read'],
    ['configRequirements/read'],
    ['skills/extraRoots/set', { extraRoots: [skillRoot] }],
    ['skills/list', { cwds: [harness.workingDirectory], forceReload: true }],
    ['thread/start'],
  ]);
  assert.deepEqual(received.map(({ sessionId, workingDirectory, signal, ...rest }) =>
    [sessionId, workingDirectory, signal instanceof AbortSignal, rest]), [
    ['codex-skill-roots-session', harness.workingDirectory, true, {}],
  ]);
});

test('no skill-root calls reach Codex without the option or when it returns no directory', async (t) => {
  let asked = 0;
  for (const [name, options] of [
    ['without the option', {}],
    ['with no directory', { additionalSkillRoots: async () => { asked += 1; return []; } }],
  ] as const) {
    await t.test(name, async (t) => {
      const codex = recordedCodex();
      const harness = await createCodexTestInstance({ processes: [codex], options });
      t.after(() => harness.dispose());
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      await session.close({ reason: 'other' });
      assert.deepEqual(methods(codex), ['initialize', 'config/read', 'configRequirements/read', 'thread/start']);
    });
  }
  assert.equal(asked, 1);
});

test('a skills/extraRoots/set response with fields a newer Codex adds opens the session', async (t) => {
  const codex = recordedCodex({ 'skills/extraRoots/set': { result: { extraRoots: ['/elsewhere'] } } });
  const harness = await createCodexTestInstance({
    processes: [codex],
    options: { additionalSkillRoots: async ({ workingDirectory }) => [join(workingDirectory, '.app-skills')] },
  });
  t.after(() => harness.dispose());

  const session = await harness.adapter.createSession(codexSessionInput(harness));
  await session.close({ reason: 'other' });
  assert.deepEqual(methods(codex), ['initialize', 'config/read', 'configRequirements/read', 'skills/extraRoots/set', 'skills/list', 'thread/start']);
});

test('a skills/extraRoots/set result that is not an object fails the session opening', async (t) => {
  const codex = recordedCodex({ 'skills/extraRoots/set': { result: ['/elsewhere'] } });
  const harness = await createCodexTestInstance({
    processes: [codex],
    options: { additionalSkillRoots: async ({ workingDirectory }) => [join(workingDirectory, '.app-skills')] },
  });
  t.after(() => harness.dispose());

  await assert.rejects(async () => harness.adapter.createSession(codexSessionInput(harness)), /codex_skill_roots_response_invalid/u);
  assert.deepEqual(methods(codex), ['initialize', 'config/read', 'configRequirements/read', 'skills/extraRoots/set']);
  assert.equal(codex.killed(), true);
});
