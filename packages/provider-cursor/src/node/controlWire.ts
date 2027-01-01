// ------------------------------------------------------------------------------------------------
//                controlWire.ts - Check Cursor's Local options and the approved first send
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import type { AgentOptions } from '@cursor/sdk';
import { ControlError, controlReason } from '@agen-ai/provider-kit';

import type { CursorControlField } from '../controlTypes.js';
import { matchesCursorModel } from '../controlReceipt.js';
import { CURSOR_DEFAULT_SETTING_SOURCES } from '../index.js';
import { selectionReader } from '../runSelectionFields.js';
import { observeCursorAgentModel } from './controlObservation.js';
import type { CursorControlRuntime } from './controls.js';
import type { CursorDisplay } from './display.js';
import type { CursorAgent, CursorCredentialRoute, CursorProviderOptions } from './options.js';

// ------------------------------------------------------------------------------------------------
//                Agent.create
// ------------------------------------------------------------------------------------------------

/** Check the actual SDK options, including omissions, before native dispatch can own a write. */
export function admitCursorCreate(
  controls: CursorControlRuntime, args: AgentOptions, route: CursorCredentialRoute, options: CursorProviderOptions, signal: AbortSignal,
): void {
  const { selection, observer, workingDirectory, cursorTeamId } = controls;
  const { model, tools, disallowedTools, settingSources, autoReview, sandboxEnabled, enableAgentRetries } = selection;
  const { apiKey, local, mcpServers, ...top } = args;
  if (!local || local.cwd !== workingDirectory || local.store !== options.agentStore
    || apiKey !== (route.kind === 'api_key_option' ? route.apiKey : undefined)
    || !isDeepStrictEqual(mcpServers ?? {}, { ...options.mcpServers })) throw new ControlError('mismatch', 'open');
  const { cwd: _cwd, store: _store, onConnectionStateChange: _connection, onMcpAuthRequest: _auth, ...localSettings } = local;
  if (!isDeepStrictEqual(top, {
    model: selectionReader().model(model, 'wire'), ...(cursorTeamId !== undefined && { teamId: cursorTeamId }), ...(tools !== undefined && { tools }),
    ...(disallowedTools !== undefined && { disallowedTools }),
  }) || !isDeepStrictEqual(localSettings, {
    settingSources: settingSources ?? CURSOR_DEFAULT_SETTING_SOURCES,
    ...controls.localRequests,
    ...(autoReview !== undefined && { autoReview }),
    ...(sandboxEnabled !== undefined && { sandboxOptions: { enabled: sandboxEnabled } }),
    ...(enableAgentRetries !== undefined && { enableAgentRetries }),
  })) throw new ControlError('mismatch', 'open');

  if (Boolean(selection.toolApproval) !== Boolean(controls.localRequests.onToolApproval)
    || Boolean(selection.mcpElicitation) !== Boolean(controls.localRequests.onMcpElicitation)) throw new ControlError('mismatch', 'open');
  controls.check();
  signal.throwIfAborted();
  observer.sent('model', 'AgentOptions.model', args.model);
  observer.sent('settingSources', 'AgentOptions.local.settingSources', local.settingSources);
  if (tools !== undefined) observer.sent('tools', 'AgentOptions.tools', args.tools);
  if (disallowedTools !== undefined) observer.sent('disallowedTools', 'AgentOptions.disallowedTools', args.disallowedTools);
  if (sandboxEnabled !== undefined) observer.sent('sandboxEnabled', 'AgentOptions.local.sandboxOptions.enabled', local.sandboxOptions?.enabled);
  if (autoReview !== undefined) observer.sent('autoReview', 'AgentOptions.local.autoReview', local.autoReview);
  if (enableAgentRetries !== undefined) observer.sent('enableAgentRetries', 'AgentOptions.local.enableAgentRetries', local.enableAgentRetries);
  if (selection.toolApproval) observer.sent('toolApproval', 'AgentOptions.local.onToolApproval', 'host');
  if (selection.mcpElicitation) observer.sent('mcpElicitation', 'AgentOptions.local.onMcpElicitation', 'host');
}

export function cursorLocalAgentId(agent: CursorAgent): string {
  try {
    const id = agent.agentId;
    if (typeof id === 'string' && id && id.trim() === id && !id.startsWith('bc-')) return id;
  } catch { /* Never expose an SDK accessor failure. */ }
  throw new ControlError('unavailable', 'open');
}

function readModel(agent: CursorAgent) {
  try { return agent.model; }
  catch { throw new ControlError('unavailable', 'open', 'model'); }
}

export function bindCursorAgent(controls: CursorControlRuntime, agent: CursorAgent, id: string, display: CursorDisplay) {
  if (!display.unchangedNativeValue(id) || display.isProtectedIdentifier(id)) throw new ControlError('unavailable', 'open');
  controls.observer.bind({ sessionId: id });
  const model = readModel(agent);
  observeCursorAgentModel(controls.observer, model, display);
  guardCursorAgent(controls, agent, model);
  controls.check();
}

function guardCursorAgent(controls: CursorControlRuntime, agent: CursorAgent, model: unknown, signal?: AbortSignal) {
  const { selection, observer } = controls;
  const { ids, fields } = observer.receipt();
  const required = fields.some(field => field.field === 'model' && field.required);
  if (model === undefined && required) throw new ControlError('incomplete', 'open', 'model');

  // The host can synchronously change a handle while returning consent. The final source guard
  // runs inside the reservation, so it must not append facts to the receipt being committed.
  controls.guard(() => {
    if (cursorLocalAgentId(agent) !== ids.sessionId) throw new ControlError('mismatch', 'send');
    const current = readModel(agent);
    if (current === undefined) {
      if (required) throw new ControlError('incomplete', 'send', 'model');
    } else if (!matchesCursorModel(selection.model, selectionReader().model(current, 'native'))) {
      throw new ControlError('mismatch', 'send', 'model');
    }
    // An interrupt during the consent callback can stop this run independently of the caller signal.
    if (signal?.aborted) throw new ControlError('canceled', 'send');
  });
}

// ------------------------------------------------------------------------------------------------
//                agent.send
// ------------------------------------------------------------------------------------------------

export async function verifyCursorSend(controls: CursorControlRuntime, agent: CursorAgent, display: CursorDisplay, signal: AbortSignal) {
  try {
    await controls.verify(signal);
    signal.throwIfAborted();
    const model = readModel(agent);
    observeCursorAgentModel(controls.observer, model, display);
    guardCursorAgent(controls, agent, model, signal);
  } catch (error) {
    // Cursor translates a preparation failure into a terminal event. Retain the safe reason before that translation.
    const state = controls.observer.receipt();
    if (state.send === 'prepared' && state.cleanup === 'pending') {
      const reason = error instanceof ControlError ? error.reason : undefined;
      controls.observer.refuse(controlReason(signal.aborted ? 'canceled' : reason?.code ?? 'unavailable',
        'send', reason?.field === 'model' ? 'model' : undefined));
    }
    throw error;
  }
}

// The peer takes mutable JSON. Detach the already validated, frozen protocol schema
// without depending on the newer peer's type exports at the supported package floor.
type WireJson = null | boolean | number | string | WireJson[] | { [key: string]: WireJson };

function wireValue(value: unknown): WireJson {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(wireValue);
  if (typeof value === 'object') return wireObject(value);
  throw new ControlError('invalid', 'send', 'structuredOutput');
}

function wireObject(value: object): Record<string, WireJson> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wireValue(item)]));
}

export function admitCursorSend(
  controls: CursorControlRuntime, mode: 'agent' | 'plan', signal: AbortSignal, turn: AgentProviderStartTurnInput,
) {
  signal.throwIfAborted();
  const { selection } = controls;
  if (mode !== (selection.mode ?? 'agent')) throw new ControlError('mismatch', 'send', 'mode');
  const sent: { field: CursorControlField; destination: string; value: unknown }[] = [
    { field: 'mode', destination: 'agent.send.mode', value: mode },
  ];
  const limits: { maxSteps?: number; maxOutputTokens?: number } = {};
  for (const field of ['maxSteps', 'maxOutputTokens'] as const) {
    const value = selection[field];
    if (value === undefined) continue;
    limits[field] = value;
    sent.push({ field, destination: `agent.send.limits.${field}`, value });
  }
  const { output, turnId } = turn;
  const outputSchema = output && wireObject(output.schema);
  if (output) {
    if (!isDeepStrictEqual(outputSchema, output.schema)) throw new ControlError('mismatch', 'send', 'structuredOutput');
    sent.push({ field: 'structuredOutput', destination: 'agent.send.outputSchema', value: true });
  }
  if (selection.abortOnCancel) sent.push({ field: 'abortOnCancel', destination: 'agent.send.signal', value: true });
  controls.bindRequests(signal, turn.deadlineAt);
  controls.reserveSend(sent, output ? { turnId, output } : undefined);
  return {
    ...(Object.keys(limits).length && { limits }),
    ...(outputSchema && { outputSchema }),
    ...(selection.abortOnCancel && { signal }),
  };
}
