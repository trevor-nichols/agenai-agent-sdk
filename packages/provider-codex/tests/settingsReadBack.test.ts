// ------------------------------------------------------------------------------------------------
//                settingsReadBack.test.ts - Each value Codex reports, read back as the catalog reads it, and one it cannot read left alone - Dependencies: nativeSettings, settingsModel
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { createCodexSessionNativeSettings } from '../src/node/session/nativeSettings.js';
import { DEFAULT, EFFECTIVE, FOUND, PRESETS, reportOf } from './support/settingsModel.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

/** The session's configuration, which Codex binds as the thread starts: every setting has a readable value here. */
const CONFIGURED = { approval_policy: 'on-request', model: 'gpt-a', model_reasoning_effort: 'low', default_permissions: ':read-only' };
const KEYS = ['approval_policy', 'model', 'reasoning_effort', 'permission_profile'] as const;
type Key = (typeof KEYS)[number];
const PARAM: Readonly<Record<Key, string>> = { approval_policy: 'approvalPolicy', model: 'model', reasoning_effort: 'effort', permission_profile: 'permissions' };
const defaults = Object.fromEntries(KEYS.map((key) => [key, DEFAULT]));

/**
 * A started session whose `thread/start` reported `report`: the member chooses `choice` for `key`, Codex accepts it, then
 * the member returns to Codex default and the session closes. What the second turn and the close send for `key`.
 */
async function chooseThenDefault(report: Readonly<Record<string, CodexJsonValue>>, key: Key, choice: string) {
  const settings = createCodexSessionNativeSettings(() => EFFECTIVE);
  settings.configure(codexTestConfiguration('read-back', defaults));
  await settings.prepare(async () => ({ config: CONFIGURED }), undefined);
  await settings.opening();
  const opened = { ...reportOf(FOUND), ...report };
  settings.observeOpening('started', opened);
  settings.collaboration.observeOpening('thread-model', opened);
  settings.settleOpening('accepted');
  const turn = async () => {
    const proposal = await settings.turn(await settings.collaboration.prepare('default', async () => PRESETS, undefined));
    proposal.settle('accepted');
    (await settings.planReturn()).settle('accepted');
    return proposal.params;
  };
  settings.select(codexTestConfiguration('read-back', { ...defaults, [key]: choice }));
  const chosen = await turn();
  settings.select(codexTestConfiguration('read-back', defaults));
  const returned = await turn();
  const unrestored = settings.takeUnrestored().map((setting) => setting.key);
  const close = await settings.restoration();
  return { chosen: chosen[PARAM[key]], returned: returned[PARAM[key]], unrestored, closed: close.params[PARAM[key]], unrestorable: close.unrestorable };
}

const UNREADABLE: readonly (readonly [Key, string, Readonly<Record<string, CodexJsonValue>>])[] = [
  ['approval_policy', 'never', { approvalPolicy: { futureForm: { review: 'always' } } }],
  ['model', 'gpt-b', { model: `gpt-${'x'.repeat(200)}` }],
  ['reasoning_effort', 'high', { reasoningEffort: 'max\u0007' }],
  ['permission_profile', ':workspace', { sandbox: { type: 'externalSandbox', networkAccess: 'restricted' }, activePermissionProfile: null }],
];

for (const [key, choice, report] of UNREADABLE) {
  test(`the ${key} Codex reported in a form the provider cannot read is left as it is and reported, never replaced by Codex's default`, async () => {
    assert.deepEqual(await chooseThenDefault(report, key, choice), {
      chosen: choice, returned: undefined, unrestored: [key], closed: undefined, unrestorable: [key],
    });
  });
}

test("with the thread's model unreadable, Codex default leaves the effort it cannot judge, and the close returns the found one", async () => {
  assert.deepEqual(await chooseThenDefault({ model: `gpt-${'x'.repeat(200)}` }, 'reasoning_effort', 'high'), {
    chosen: 'high', returned: undefined, unrestored: ['reasoning_effort'], closed: FOUND.effort, unrestorable: [],
  });
});

test('every form Codex accepts and reports is read back as the catalog reads it: a granular approval policy and non-ASCII ids return at close', async () => {
  const granular = { granular: { sandbox_approval: true, rules: false, mcp_elicitations: true } };
  const report = { approvalPolicy: granular, model: 'modèle-équipe', activePermissionProfile: { id: 'équipe:lecture', extends: null } };
  const found = await Promise.all(([['approval_policy', 'never'], ['model', 'gpt-b'], ['permission_profile', ':workspace']] as const)
    .map(async ([key, choice]) => [key, (await chooseThenDefault(report, key, choice)).returned] as const));

  assert.deepEqual(Object.fromEntries(found), { approval_policy: granular, model: 'modèle-équipe', permission_profile: 'équipe:lecture' });
});
