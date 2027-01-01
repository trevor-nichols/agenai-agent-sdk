// ------------------------------------------------------------------------------------------------
//                runSelection.ts - Primary Cursor run correlation and selection reconciliation
// ------------------------------------------------------------------------------------------------

import { agentProtocolSerializedJsonBytes } from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';
import { equalCursorParameters } from '../controlReceipt.js';
import type { CursorRunSelection } from '../runSelection.js';
import { selectionLimit, selectionProtected, selectionReader, type CursorSelectionModel } from '../runSelectionFields.js';

type Parameters = CursorSelectionModel['params'];
type Surface = {
  agentId: string | undefined;
  runId: string | undefined;
  requestId: string | undefined;
  model: CursorSelectionModel | undefined;
};
type Unavailable = Extract<CursorRunSelection, { kind: 'unavailable' }>;
type Conflict = Extract<CursorRunSelection, { kind: 'conflict' }>;
const unavailable = (reason: Unavailable['reason']): Unavailable => Object.freeze({ kind: 'unavailable', reason });
const conflict = (reason: Conflict['reason']): Conflict => Object.freeze({ kind: 'conflict', reason });

// Projection also inspects these fields for unknown native data. Share only
// the fields actually read, including an empty slot for an accessor that failed.
type Observations = Map<string, unknown>;
function field(value: object, name: string, observations?: Observations): unknown {
  observations?.set(name, undefined);
  const data: unknown = Reflect.get(value, name);
  observations?.set(name, data);
  return data;
}

function conflictsWithAgent(id: unknown, expected: string) {
  return id !== undefined && id !== expected;
}

type AgentObservation = { onMatch?: () => void; onConflict?: () => void };
type HandleIdentity = AgentObservation & { expectedAgentId: string };
type ApprovalGuard = { readonly variant: Required<CursorSelectionModel>; readonly closeMcpApprovals: () => void };
function snapshot(value: unknown, handle: HandleIdentity | undefined, observations?: Observations): Surface {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid Cursor run.');
  // Native Run is a class with getters. Read each allowed property once and never
  // enumerate the handle, result, or their unrelated SDK fields.
  const read = selectionReader();
  const optional = (input: unknown) => input === undefined ? undefined : read.text(input);
  const observedId = handle && 'agentId' in value ? value.agentId : undefined;
  // A later getter can fail and invalidate this snapshot. Stop grants on the first contradiction
  // without publishing any native identity before the final credential check.
  if (handle) {
    if (observedId === handle.expectedAgentId) handle.onMatch?.();
    else if (conflictsWithAgent(observedId, handle.expectedAgentId)) handle.onConflict?.();
  }
  const agentId = optional(observedId);
  const runId = optional(field(value, 'id', observations));
  const requestId = optional(field(value, 'requestId', observations));
  const model = field(value, 'model', observations);
  const surface = { agentId, runId, requestId, model: model === undefined ? undefined : read.model(model, 'native') };
  if (agentProtocolSerializedJsonBytes(surface) > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT) throw selectionLimit;
  return surface;
}

function equalModels(left: CursorSelectionModel, right: CursorSelectionModel) {
  return left.id === right.id && left.maxMode === right.maxMode && equalCursorParameters(left.params, right.params);
}

// Two optional fields give four compatible presence combinations. Retain distinct
// observations, including contradictions, so the final guard checks all their text.
const initLimit = 4;

function contradicts(left: CursorSelectionModel, right: CursorSelectionModel) {
  return left.id !== right.id
    || (left.maxMode !== undefined && right.maxMode !== undefined && left.maxMode !== right.maxMode)
    || (left.params !== undefined && right.params !== undefined && !equalCursorParameters(left.params, right.params));
}

/** One collector per original send. A rejected send or wait contributes no observation. */
export function createCursorRunSelectionCollector(expectedAgentId: string) {
  let handle: Surface | undefined;
  let result: Surface | undefined;
  let issue: Unavailable | undefined;
  const initializations: CursorSelectionModel[] = [];

  function initContradicts(...models: (CursorSelectionModel | undefined)[]) {
    return initializations.some(init => models.some(model => model && contradicts(init, model))
      || initializations.some(other => contradicts(init, other)));
  }

  function observe(copy: () => void) {
    if (issue) return;
    try { copy(); }
    catch (cause) {
      issue = unavailable(cause === selectionLimit ? 'limit' : cause === selectionProtected ? 'protected' : 'invalid');
    }
  }

  function report(canPublish: (value: string) => boolean): CursorRunSelection {
    if (issue) return issue;
    if (!handle) return unavailable('no_run');
    if (!result) return unavailable('no_result');

    // Consult the guard at publication, after any late credential learning. Check both
    // candidates before naming a conflict. No field is rewritten to make it admissible.
    const safe = (text: string | undefined) => text === undefined || canPublish(text) === true;
    const safeParams = (params: Parameters) => !params || params.every(({ id, value }) => safe(id) && safe(value));
    try {
      for (const surface of [handle, result]) {
        if (!safe(surface.agentId) || !safe(surface.runId) || !safe(surface.requestId)
          || !safe(surface.model?.id) || !safeParams(surface.model?.params)) return unavailable('protected');
      }
      for (const init of initializations) {
        if (!safe(init.id) || !safeParams(init.params)) return unavailable('protected');
      }
    } catch { return unavailable('protected'); }

    const { agentId, runId } = handle;
    if (conflictsWithAgent(agentId, expectedAgentId)) return conflict('agent_id');
    if (runId !== undefined && result.runId !== undefined && runId !== result.runId) return conflict('run_id');
    if (handle.requestId !== undefined && result.requestId !== undefined && handle.requestId !== result.requestId) return conflict('request_id');
    const requestId = result.requestId ?? handle.requestId;
    if (!agentId || !runId || !result.runId || !requestId) return unavailable('missing_identity');

    const model = result.model ?? handle.model;
    if (!model) return unavailable('missing_model');
    if (handle.model && result.model && !equalModels(handle.model, result.model)) return conflict('model');
    if (initContradicts(model)) return conflict('model');
    const source = result.model ? handle.model ? 'handle_and_result' : 'result' : 'handle';
    const selection = Object.freeze({ kind: 'reported', agentId, runId, requestId, source, model } as const);
    return agentProtocolSerializedJsonBytes(selection) > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT ? unavailable('limit') : selection;
  }

  return {
    // Compare only detached claims. The receipt can stop grants on a contradiction at ingress,
    // but the legacy report and its final publication guard still own identity and disclosure.
    primary: (approved: CursorSelectionModel) => ({
      handle, result, unreadable: issue !== undefined,
      // Even without agentId the original send's handle can disprove the approved variant.
      handleConflict: handle?.model !== undefined && contradicts(handle.model, approved),
      initConflict: initContradicts(approved, handle?.model, result?.model),
    }),
    observeHandle(value: unknown, identity?: AgentObservation) {
      observe(() => {
        if (handle) issue = unavailable('invalid');
        else handle = snapshot(value, { ...identity, expectedAgentId });
      });
    },
    observeResult(value: unknown) {
      const fields: Observations = new Map();
      observe(() => {
        if (result) issue = unavailable('invalid');
        else result = snapshot(value, undefined, fields);
      });
      return fields;
    },
    observeInit(value: unknown, approvals?: ApprovalGuard) {
      if (!handle?.runId || !value || typeof value !== 'object') return;
      const checkOnly = handle.agentId === undefined ? approvals : undefined;
      if (!checkOnly && handle.agentId !== expectedAgentId) return;
      const runId = handle.runId;
      const fields: Observations = new Map();
      const readClaim = () => {
        if (field(value, 'type', fields) !== 'system' || field(value, 'subtype', fields) !== 'init'
          || field(value, 'agent_id', fields) !== expectedAgentId || field(value, 'run_id', fields) !== runId) return;
        const model = field(value, 'model', fields);
        if (model !== undefined) return selectionReader().model(model, 'native');
      };
      if (checkOnly) {
        // A correlated init can disprove approval without establishing ownership of the handle.
        // Keep its claim and any read failure out of the v1 report and the ambiguous receipt.
        let blocked: boolean;
        try {
          const claim = readClaim();
          blocked = claim !== undefined && contradicts(claim, checkOnly.variant);
        } catch { blocked = true; }
        if (blocked) checkOnly.closeMcpApprovals();
        return fields;
      }
      observe(() => {
        const claim = readClaim();
        if (!claim) return;
        if (initializations.some((previous) => equalModels(previous, claim))) return;
        if (initializations.length === initLimit) throw selectionLimit;
        initializations.push(claim);
      });
      return fields;
    },
    report,
  };
}
