// ------------------------------------------------------------------------------------------------
//                settingNotices.test.ts - What the settings controller tells a turn, each notice about one setting and value (item 7, round 28)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_DEFAULT_OPTION_ID } from '../src/node/configurationCatalog.js';
import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings } from '../src/node/sessionSettings.js';
import type { OpenCodeSettingNotice } from '../src/node/settingReports.js';
import { OpenCodeTransportError } from '../src/node/transport/client.js';

/** A session OpenCode holds, whose read after a write fails while `failing` is set. */
function scripted(start: { agent?: string; model?: string } = {}) {
  const state = { ...start };
  const control = { failing: false };
  let wrote = false;
  const client = { request: async (request: { method: string; path: string; body?: unknown }) => {
    if (request.method === 'GET') {
      if (wrote && control.failing) throw new OpenCodeTransportError('unavailable', 'session.get', { status: 503 });
      wrote = false;
      return { data: { id: 'ses_notice', ...(state.agent ? { agent: state.agent } : {}),
        ...(state.model ? { model: { providerID: 'openai', id: state.model, variant: 'default' } } : {}) } } as never;
    }
    const body = request.body as { agent?: string; model?: { id: string } };
    if (request.path.endsWith('/agent')) state.agent = body.agent;
    else state.model = body.model!.id;
    wrote = true;
    return undefined as never;
  } };
  return { state, control, client };
}
const EFFECTIVE = { agents: [{ id: 'plan', label: 'Plan' }], models: [], defaultAgent: 'build',
  defaultModel: { ref: 'openai/sol', providerID: 'openai', id: 'sol', label: 'Sol' } } as never;
const brief = (notices: readonly OpenCodeSettingNotice[]) => notices.map((entry) => {
  const value = 'value' in entry ? entry.value : undefined;
  return [entry.kind, entry.setting, typeof value === 'object' ? `${value.providerID}/${value.id}` : value];
});

test('an unconfirmed write is told for its own setting and value: two settings give two notices, and a later write of one that OpenCode '
  + 'reports drops only that one\'s', async () => {
  for (const later of [false, true]) {
    const { control, client } = scripted({ agent: 'build', model: 'sol' });
    const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_notice', selections: new Map() });
    control.failing = true;
    await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'custom'], ['model', 'openai/terra']]) });
    control.failing = false;
    if (later) await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'review'], ['model', 'openai/terra']]) });
    const told = await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, interactionMode: 'default' });
    assert.deepEqual(brief(told), later ? [['unconfirmed', 'model', 'openai/terra']]
      : [['unconfirmed', 'agent', 'custom'], ['unconfirmed', 'model', 'openai/terra']]);
    assert.deepEqual(await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, interactionMode: 'default' }), [], 'told once');
  }
});

test('a value the provider keeps because OpenCode\'s own is unknown is told once for that value, and again only for another; '
  + 'close, which has no turn to tell, reports it though a turn was told', async () => {
  const { state, client } = scripted();
  const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_notice', selections: new Map() });
  const unknown = { agents: [{ id: 'plan', label: 'Plan' }], models: [] } as never;
  await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'custom']]) });
  await settings.select({ client, owner: openCodeBackgroundWrites, effective: unknown, selections: new Map([['agent', OPENCODE_DEFAULT_OPTION_ID]]) });
  assert.equal(state.agent, 'custom');
  assert.deepEqual(brief(await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: unknown, interactionMode: 'default' })), [['unrestored', 'agent', 'custom']]);
  assert.deepEqual(await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: unknown, interactionMode: 'default' }), []);
  const reported: string[] = [];
  await settings.close({ owner: openCodeBackgroundWrites, client: async () => client, effective: () => unknown, report: (code) => reported.push(code) });
  assert.deepEqual([state.agent, reported], ['custom', ['opencode_default_not_restored']]);
});
