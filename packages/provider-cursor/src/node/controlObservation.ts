// ------------------------------------------------------------------------------------------------
//                controlObservation.ts - Preserve primary Cursor facts after the last credential check
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { ControlError, controlReason } from '@agen-ai/provider-kit';

import { cursorControlTools, type CursorControlObserver, type CursorControlTool } from '../controlTypes.js';
import { cursorInventoryLimit, differentCursorTools } from '../controlReceipt.js';
import type { CursorRunSelection } from '../runSelection.js';
import { selectionReader, type CursorSelectionModel } from '../runSelectionFields.js';
import type { CursorDisplay } from './display.js';
import type { createCursorRunSelectionCollector } from './runSelection.js';

type Primary = ReturnType<typeof createCursorRunSelectionCollector>['primary'];
type Inventory = Readonly<{ names: readonly CursorControlTool[]; partial: boolean }>;
type Guard = (value: string) => boolean;

function modelValues(model?: CursorSelectionModel) {
  return model ? [model.id, ...(model.params ?? []).flatMap(({ id, value }) => [id, value])] : [];
}

function publishable(values: readonly string[], guard: Guard) {
  return values.every(value => guard(value) === true) && guard(values.join('')) === true;
}

/** An agent can omit its model. Only a safe, complete report can satisfy pre-input proof. */
export function observeCursorAgentModel(observer: CursorControlObserver, value: unknown, display: CursorDisplay): void {
  if (value === undefined) return;
  try {
    const model = selectionReader().model(value, 'native');
    if (!publishable(modelValues(model), text => !display.isProtectedIdentifier(text) && !!display.unchangedNativeValue(text))) {
      throw new ControlError('unavailable', 'open', 'model');
    }
    observer.reported('model', 'agent.model', model);
  } catch {
    throw new ControlError('unavailable', 'open', 'model');
  }
  const state = observer.receipt();
  if (state.overflow) throw new ControlError('incomplete', 'open', 'model');
  if (state.fields.some(field => field.field === 'model' && field.outcome === 'mismatch')) {
    throw new ControlError('mismatch', 'open', 'model');
  }
}

// Unknown names include private MCP tools. Keep only the fact that part of the list was withheld.
function inventory(value: unknown): Inventory {
  if (!Array.isArray(value) || value.length > AGENT_PROTOCOL_COLLECTION_MAX_LENGTH) throw new TypeError();
  const names = new Set<CursorControlTool>();
  let partial = false;
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index)?.value;
    const known = cursorControlTools.find(name => name === item);
    if (!known || names.has(known)) partial = true;
    else names.add(known);
  }
  return { names: [...names], partial };
}

/** Read only projected system/init metadata. Never read SDK getters a second time. */
export function createCursorControlObservation(
  observer: CursorControlObserver, primary: Primary, approved: Required<CursorSelectionModel>, closeMcpApprovals?: () => void,
) {
  const inventories: Inventory[] = [];
  let incomplete = false;

  function observeHandle() {
    // Without the handle's run ID, later initialization messages cannot be correlated.
    // Stop approvals now and leave identity and settlement to the existing publication checks.
    const { handle, unreadable, handleConflict } = primary(approved);
    if (!handle?.runId || unreadable || handleConflict) closeMcpApprovals?.();
  }

  function observeInit(value: unknown) {
    const { handle, unreadable, initConflict } = primary(approved);
    if (unreadable || initConflict) closeMcpApprovals?.();
    if (!handle?.agentId || !handle.runId || !value || typeof value !== 'object') return;
    try {
      if (!('type' in value && value.type === 'system' && 'subtype' in value && value.subtype === 'init'
        && 'agent_id' in value && value.agent_id === handle.agentId && 'run_id' in value && value.run_id === handle.runId)
        || !('tools' in value)) return;
      const tools = value.tools;
      if (tools === undefined) return;
      const entry = inventory(tools);
      if (inventories.some(previous => previous.partial === entry.partial && !differentCursorTools(previous.names, entry.names))) return;
      if (inventories.length >= cursorInventoryLimit) incomplete = true;
      else inventories.push(entry);
    } catch { incomplete = true; }
  }

  function publish(report: CursorRunSelection, guard: Guard, cancelRequested: boolean) {
    const { send } = observer.receipt();
    if (send !== 'dispatched' && send !== 'uncertain') return;
    const invalidate = (code: 'ambiguous' | 'mismatch' | 'incomplete', field?: 'model' | 'toolInventory') =>
      observer.invalidate(controlReason(code, 'observe', field));
    try {
      if (cancelRequested) observer.cancel();
      const { handle, result, initConflict } = primary(approved);
      // The existing collector has already compared both identities and consulted the publication guard.
      if (report.kind === 'conflict' && report.reason !== 'model') return invalidate('mismatch');
      if (report.kind === 'unavailable' && report.reason !== 'missing_model') {
        return invalidate(report.reason === 'missing_identity' ? 'ambiguous' : 'incomplete');
      }
      const requestId = result?.requestId ?? handle?.requestId;
      if (!handle?.agentId || handle.agentId !== observer.receipt().ids.sessionId || !handle.runId
        || handle.runId !== result?.runId || !requestId) return invalidate('ambiguous');
      const values = [handle.agentId, handle.runId, requestId, ...modelValues(handle.model), ...modelValues(result.model),
        ...inventories.flatMap(item => item.names)];
      if (!publishable(values, guard)) return invalidate('incomplete');
      observer.bind({ runId: handle.runId, requestId });
      if (handle.model) observer.reported('model', 'Run.model', handle.model);
      if (result.model) observer.reported('model', 'RunResult.model', result.model);
      if (initConflict || report.kind === 'conflict') {
        if (initConflict) observer.conflict('model', 'system/init.model');
        invalidate('mismatch', 'model');
      } else if (report.kind === 'unavailable') invalidate('incomplete', 'model');
      else if (observer.receipt().fields.some(entry => entry.field === 'model' && entry.outcome === 'mismatch')) {
        invalidate('mismatch', 'model');
      }

      for (const item of inventories) observer.reported('toolInventory', 'system/init.tools', item);
      const first = inventories[0];
      if (first && inventories.some(item => differentCursorTools(first.names, item.names))) {
        observer.conflict('toolInventory', 'system/init.tools');
        invalidate('mismatch', 'toolInventory');
      } else if (incomplete) invalidate('incomplete', 'toolInventory');
    } catch {
      // Native failure and settlement retain their original meaning when evidence cannot be published.
      invalidate('incomplete');
    }
  }

  return { observeHandle, observeInit, publish };
}
