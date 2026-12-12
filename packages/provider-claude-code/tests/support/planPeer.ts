// ------------------------------------------------------------------------------------------------
//                planPeer.ts - The real SDK against a scripted peer, for plan-mode ownership tests (checklist 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import { controlsIn, drain, INITIALIZE, PEER_SESSION, peerUuid, type openRealPeer } from './realPeer.js';

export const settings = (defaultMode: string) => ({ type: 'control_response', response: { subtype: 'success',
  request_id: 'recorded-settings', response: { effective: { permissions: { defaultMode } }, sources: [] } } });
export const accepted = (index: number) => ({ type: 'control_response', response: { subtype: 'success', request_id: `recorded-mode-${index}`, response: {} } });
export const refused = (index: number) => ({ type: 'control_response', response: { subtype: 'error', request_id: `recorded-mode-${index}`,
  error: 'Synthetic refusal: this session cannot switch to bypassPermissions' } });
export const result = (prompt: string, index: number) => ({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed',
  session_id: PEER_SESSION, uuid: peerUuid(20_000 + index), user_message_uuids: [prompt], result: 'Done.' });
export const launched = (mode: string) => ({ ...INITIALIZE, response: { ...INITIALIZE.response,
  response: { ...INITIALIZE.response.response, current_permission_mode: mode } } });
/** Claude answers `count` prompts in order. */
export const turns = (count: number) => Array.from({ length: count }, (_, index) => [{ awaitUser: `prompt-${index + 1}` }, { write: result(`prompt-${index + 1}`, index + 1) }]).flat();

export type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof openRealPeer>>['session']>>;
export const run = (session: Opened, id: string, interactionMode: 'plan' | 'default') => drain(session.startTurn({ turnId: parseAgentTurnId(id), interactionMode,
  parts: [{ type: 'text', text: 'Go.' }] } as never).outputs[Symbol.asyncIterator]());
export const modes = async (traffic: () => Promise<readonly { in?: string }[]>) => controlsIn(await traffic(), 'set_permission_mode').map((request) => request.mode);
export const outcome = (events: readonly AgentEvent[]) => (events.at(-1)?.type === 'turn.completed' ? (events.at(-1)!.payload as { outcome: string }).outcome : undefined);
export const notRestored = (events: readonly AgentEvent[]) => events.flatMap((event, index) => event.type === 'runtime.warning'
  && ['claude_code_mode_not_restored', 'claude_code_mode_restore_unconfirmed'].includes((event.payload as { code: string }).code) ? [index] : []);

export async function select(session: Opened, optionId: string) {
  if (session.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  return session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode', expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId } } } as never);
}

/** The mode in effect as the catalog shows it, on its `claude-default` option. */
export async function inEffect(session: Opened) {
  if (session.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const field = (await session.configuration.listConfiguration()).fields.find((entry) => entry.key === 'permission_mode');
  if (field?.fieldKind !== 'single_select') return assert.fail('the permission mode is a single select');
  return { selected: field.currentValue, shown: field.options.find((option) => option.optionId === 'claude-default')?.label };
}
