// ------------------------------------------------------------------------------------------------
//                grokBuildWritePaths.ts - Fixtures and wire assertions for the effort write routes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';
import { grokBuildConfigOption, type GrokBuildPeer, type GrokBuildPeerMessage } from '@agen-ai/provider-grok-build/testing';
import { GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './grokBuildAdapterTestHarness.js';
import { recordedModelRow, recordedModelRows, type GrokBuildRow } from './grokBuildReasoningEfforts.js';

export const A = 'grok-4.7';
export const B = 'grok-4.6';
export const PLAIN = 'grok-fixture-plain';
export const X = 'xhigh';
export const OMITTED = 'grok_build_effort_not_sent';

// Source-derived model shape (Grok Build 1.0.45 source, agent/config.rs:4889-4917): no support flag or effort list.
export const plainModel = (modelId = PLAIN) => ({ modelId, name: 'Plain model' });

export function withoutEffort(modelId: string, effort = X): GrokBuildRow {
  const row = recordedModelRow(modelId);
  const meta = row._meta as { reasoningEfforts: GrokBuildRow[] };
  return { ...row, _meta: { ...meta, reasoningEfforts: meta.reasoningEfforts.filter(({ value }) => value !== effort) } };
}

export function modelState(currentModelId: string, ...overrides: GrokBuildRow[]) {
  const replaced = new Set(overrides.map(({ modelId }) => modelId));
  return { currentModelId, availableModels: [...recordedModelRows().filter(({ modelId }) => !replaced.has(modelId)), ...overrides] };
}

export function configReply(model: string, effort: string | undefined, permissionMode = 'default') {
  return { configOptions: [
    grokBuildConfigOption('model', model),
    ...(effort === undefined ? [] : [grokBuildConfigOption('reasoning_effort', effort)]),
    grokBuildConfigOption('permission_mode', permissionMode),
  ] };
}

export function newReply(model: string, effort: string | undefined, models = modelState(model)) {
  return { sessionId: GROK_BUILD_TEST_THREAD_ID, models, ...configReply(model, effort) };
}

export function setter(frame: GrokBuildPeerMessage) {
  return frame.method === 'session/set_config_option'
    ? frame.params as { sessionId: string; configId: string; value: string }
    : undefined;
}

export function setters(peer: GrokBuildPeer, from = 0) {
  return peer.received.slice(from).flatMap((frame) => {
    const item = setter(frame);
    return item ? [[item.configId, item.value]] : [];
  });
}

export const modelWrite = (value: string) => ['model', value];
export const effortWrite = (value: string) => ['reasoning_effort', value];

export function select(session: AgentProviderSession, key: string, optionId: string) {
  const control = session.configuration;
  assert.equal(control.kind, 'selectable');
  return control.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId },
  } });
}

export function warnings(outputs: readonly AgentProviderOutput[] = []) {
  return outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
    ? [output.event.payload] : []);
}

export function eventTypes(outputs: readonly AgentProviderOutput[]) {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
}

export function turn(session: AgentProviderSession, id = 'write-path-next', mode: 'default' | 'plan' = 'default') {
  return Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(id), interactionMode: mode }).outputs);
}

export async function completedTurn(session: AgentProviderSession, id?: string) {
  const outputs = await turn(session, id);
  const terminal = outputs.findLast((output) => output.kind === 'event' && output.event.type === 'turn.completed');
  assert.equal(terminal?.kind === 'event' && terminal.event.type === 'turn.completed' && terminal.event.payload.outcome, 'completed');
  return outputs;
}
