// ------------------------------------------------------------------------------------------------
//                runSelection.ts - Primary Cursor run correlation and selection reconciliation
// ------------------------------------------------------------------------------------------------

import { agentProtocolSerializedJsonBytes } from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';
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

function snapshot(value: unknown, handle: boolean, observations?: Observations): Surface {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid Cursor run.');
  // Native Run is a class with getters. Read each allowed property once and never
  // enumerate the handle, result, or their unrelated SDK fields.
  const read = selectionReader();
  const optional = (input: unknown) => input === undefined ? undefined : read.text(input);
  const agentId = handle && 'agentId' in value ? optional(value.agentId) : undefined;
  const runId = optional(field(value, 'id', observations));
  const requestId = optional(field(value, 'requestId', observations));
  const model = field(value, 'model', observations);
  const surface = { agentId, runId, requestId, model: model === undefined ? undefined : read.model(model, 'native') };
  if (agentProtocolSerializedJsonBytes(surface) > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT) throw selectionLimit;
  return surface;
}

function equalParameters(left: Parameters, right: Parameters): boolean {
  if (!left || !right) return left === right;
  if (left.length !== right.length) return false;
  const values = new Map(left.map(({ id, value }) => [id, value]));
  return right.every(({ id, value }) => values.get(id) === value);
}

function equalModels(left: CursorSelectionModel, right: CursorSelectionModel) {
  return left.id === right.id && left.maxMode === right.maxMode && equalParameters(left.params, right.params);
}

// Two optional fields give four compatible presence combinations. Retain distinct
// observations, including contradictions, so the final guard checks all their text.
const initLimit = 4;

function contradicts(left: CursorSelectionModel, right: CursorSelectionModel) {
  return left.id !== right.id
    || (left.maxMode !== undefined && right.maxMode !== undefined && left.maxMode !== right.maxMode)
    || (left.params !== undefined && right.params !== undefined && !equalParameters(left.params, right.params));
}

/** One collector per original send. A rejected send or wait contributes no observation. */
export function createCursorRunSelectionCollector(expectedAgentId: string) {
  let handle: Surface | undefined;
  let result: Surface | undefined;
  let issue: Unavailable | undefined;
  const initializations: CursorSelectionModel[] = [];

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
    if (agentId !== undefined && agentId !== expectedAgentId) return conflict('agent_id');
    if (runId !== undefined && result.runId !== undefined && runId !== result.runId) return conflict('run_id');
    if (handle.requestId !== undefined && result.requestId !== undefined && handle.requestId !== result.requestId) return conflict('request_id');
    const requestId = result.requestId ?? handle.requestId;
    if (!agentId || !runId || !result.runId || !requestId) return unavailable('missing_identity');

    const model = result.model ?? handle.model;
    if (!model) return unavailable('missing_model');
    if (handle.model && result.model && !equalModels(handle.model, result.model)) return conflict('model');
    for (const init of initializations) {
      if (contradicts(init, model) || initializations.some((other) => contradicts(init, other))) return conflict('model');
    }
    const source = result.model ? handle.model ? 'handle_and_result' : 'result' : 'handle';
    const selection = Object.freeze({ kind: 'reported', agentId, runId, requestId, source, model } as const);
    return agentProtocolSerializedJsonBytes(selection) > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT ? unavailable('limit') : selection;
  }

  return {
    observeHandle(value: unknown) {
      observe(() => {
        if (handle) issue = unavailable('invalid');
        else handle = snapshot(value, true);
      });
    },
    observeResult(value: unknown) {
      const fields: Observations = new Map();
      observe(() => {
        if (result) issue = unavailable('invalid');
        else result = snapshot(value, false, fields);
      });
      return fields;
    },
    observeInit(value: unknown) {
      if (!handle?.runId || handle.agentId !== expectedAgentId || !value || typeof value !== 'object') return;
      const runId = handle.runId;
      const fields: Observations = new Map();
      observe(() => {
        if (field(value, 'type', fields) !== 'system' || field(value, 'subtype', fields) !== 'init'
          || field(value, 'agent_id', fields) !== expectedAgentId || field(value, 'run_id', fields) !== runId) return;
        const model = field(value, 'model', fields);
        if (model === undefined) return;
        const claim = selectionReader().model(model, 'native');
        if (initializations.some((previous) => equalModels(previous, claim))) return;
        if (initializations.length === initLimit) throw selectionLimit;
        initializations.push(claim);
      });
      return fields;
    },
    report,
  };
}
