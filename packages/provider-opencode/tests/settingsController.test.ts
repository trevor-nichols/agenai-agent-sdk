// ------------------------------------------------------------------------------------------------
//                settingsController.test.ts - The settings controller after close, and a selection it cannot apply whole (item 7, round 28)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings } from '../src/node/sessionSettings.js';

/** A session OpenCode holds, recording every write. */
function scripted(start: { agent?: string; model?: string } = {}) {
  const state = { ...start };
  const writes: [string, string][] = [];
  const client = { request: async (request: { method: string; path: string; body?: unknown }) => {
    if (request.method === 'GET') {
      return { data: { id: 'ses_controller', ...(state.agent ? { agent: state.agent } : {}),
        ...(state.model ? { model: { providerID: 'openai', id: state.model, variant: 'default' } } : {}) } } as never;
    }
    const body = request.body as { agent?: string; model?: { id: string } };
    if (request.path.endsWith('/agent')) writes.push(['agent', state.agent = body.agent!]);
    else writes.push(['model', state.model = body.model!.id]);
    return undefined as never;
  } };
  return { state, writes, client };
}
const EFFECTIVE = { agents: [{ id: 'plan', label: 'Plan' }], models: [], defaultAgent: 'build',
  defaultModel: { ref: 'openai/sol', providerID: 'openai', id: 'sol', label: 'Sol' } } as never;

test('once close is asked, a turn and a selection are refused before they write, and a plan turn\'s end leaves the putting back to close',
  async () => {
  const { writes, client } = scripted({ agent: 'build', model: 'sol' });
  const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_controller', selections: new Map() });
  await settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'custom']]) });
  const closing = settings.close({ owner: openCodeBackgroundWrites, client: async () => client, effective: () => EFFECTIVE });
  await assert.rejects(settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, interactionMode: 'default' }), { name: 'AbortError' });
  await assert.rejects(settings.select({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE, selections: new Map([['agent', 'review']]) }), { name: 'AbortError' });
  assert.deepEqual(await settings.endPlanTurn({ client, owner: openCodeBackgroundWrites, effective: EFFECTIVE }), { restored: true, notices: [] });
  await closing;
  assert.deepEqual(writes, [['agent', 'custom'], ['agent', 'build']]);
});

test('a selection with a setting OpenCode cannot be given (a variant while no model is known) is applied not at all: it writes nothing, '
  + 'and a later turn does not take it', async () => {
  const { writes, client } = scripted({ agent: 'build' });
  const settings = createOpenCodeSessionSettings({ nativeSessionId: 'ses_controller', selections: new Map() });
  const unknown = { agents: [{ id: 'plan', label: 'Plan' }], models: [], defaultAgent: 'build' } as never;
  assert.deepEqual(await settings.select({ client, owner: openCodeBackgroundWrites, effective: unknown, selections: new Map([['agent', 'custom'], ['variant', 'high']]) }), ['model']);
  await settings.beginTurn({ client, owner: openCodeBackgroundWrites, effective: unknown, interactionMode: 'default' });
  assert.deepEqual(writes, []);
});
