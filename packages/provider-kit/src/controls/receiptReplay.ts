// ------------------------------------------------------------------------------------------------
//                receiptReplay.ts - Derive receipt state from a bounded sequence of native observations
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_COLLECTION_MAX_LENGTH as collectionLimit, agentProtocolSerializedJsonBytes as bytes, type AgentJsonValue,
} from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';

import type { ControlFieldSpec, ControlReceipt, ControlReceiptObserver, ControlReceiptSpec } from './receipt.js';
import { check, detached, equal, id, invalid, oneOf, record } from './receiptData.js';
import { CONTROL_REASON_CODES, ControlError, controlReason, type ControlReason, type ControlRuntime } from './types.js';

type Field<F extends string> = ControlReceipt<string, F>['fields'][number];
type Fact<F extends string> = ControlReceipt<string, F>['observations'][number];

// Reserve room for four ID assignments, reasons, send transitions, terminal and two cleanup observations.
// Even after ordinary details overflow, leave two additional slots and 2 KiB for late conflicts.
const conflictBytes = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - 4096;
const conflictCount = collectionLimit - 12;
const detailBytes = conflictBytes - 2048;
const detailCount = conflictCount - 2;

function fieldName<F extends string>(schema: Pick<ControlReceiptSpec<string, F>, 'fields'>, value: unknown): F {
  const known = (key: string): key is F => Object.hasOwn(schema.fields, key);
  const key = id(value);
  return known(key) ? key : invalid();
}

function reason<F extends string>(schema: Pick<ControlReceiptSpec<string, F>, 'fields'>, input: unknown): ControlReason<F> {
  const data = record(input);
  const result = controlReason(
    oneOf(data.code, CONTROL_REASON_CODES),
    oneOf(data.phase, ['discover', 'prepare', 'open', 'send', 'observe', 'cleanup']),
    'field' in data ? fieldName(schema, data.field) : undefined,
  );
  check(equal(result, data));
  return result;
}

function runtime(input: unknown): ControlRuntime {
  const data = record(input);
  const result = Object.freeze({
    version: id(data.version), route: id(data.route),
    ...('executableVersion' in data ? { executableVersion: id(data.executableVersion) } : {}),
    ...('platform' in data ? { platform: id(data.platform) } : {}),
  });
  check(equal(result, data));
  return result;
}

function valueFor(spec: ControlFieldSpec, value: unknown): AgentJsonValue {
  const data = detached(value, 3);
  check(spec.accepts(data) === true);
  return data;
}

function checked<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, receipt: ControlReceipt<P, F>,
): ControlReceipt<P, F> {
  const snapshot = Object.freeze(receipt);
  check(bytes(snapshot) <= AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
  if (schema.validate) check(schema.validate(snapshot) === true);
  return snapshot;
}

function initial<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, data: Record<string, unknown>,
): ControlReceipt<P, F> {
  id(schema.provider);
  const { schemaRevision } = schema;
  check(schemaRevision === undefined || (Number.isSafeInteger(schemaRevision) && schemaRevision >= 2));
  const common = {
    ...(schemaRevision === undefined ? {} : { schemaRevision }),
    version: 1, provider: schema.provider, revision: 1, ids: Object.freeze({}), cleanup: 'pending',
    observations: Object.freeze([]), canceled: false, overflow: false,
  } as const;
  if ('refusal' in data) {
    check(Object.keys(data).length === 1);
    const refusal = reason(schema, data.refusal);
    check(refusal.phase === 'discover' || refusal.phase === 'prepare');
    return checked(schema, { ...common, send: 'refused', refusal, fields: Object.freeze([]) });
  }
  const selection = record(data.selection);
  const required = 'requireBeforeInput' in data ? data.requireBeforeInput : [];
  check(Object.keys(data).length === ('requireBeforeInput' in data ? 5 : 4));
  check(Array.isArray(required) && new Set(required).size === required.length);
  for (const key of [...Object.keys(selection), ...required]) fieldName(schema, key);
  const fields = Object.keys(schema.fields).sort().map((name): Field<F> => {
    const field = fieldName(schema, name);
    const spec = schema.fields[field];
    const mustReport = required.includes(field);
    check(!mustReport || spec.earliest === 'before_input');
    const supplied = Object.hasOwn(selection, field);
    return Object.freeze({
      field, scope: oneOf(spec.scope, ['session', 'turn', 'run', 'request']),
      earliest: oneOf(spec.earliest, ['before_input', 'during_run', 'unavailable']), required: mustReport,
      ...(supplied ? { selected: valueFor(spec, selection[field]) } : {}),
      outcome: 'unavailable', reason: supplied ? 'missing' : 'inherited',
    });
  });
  check(fields.length <= collectionLimit);
  const ready = checked(schema, {
    ...common, send: 'prepared', proposalRevision: id(data.proposalRevision), launchId: id(data.launchId),
    runtime: runtime(data.runtime), fields: Object.freeze(fields),
  });
  check(bytes(ready) <= detailBytes);
  return ready;
}

// ------------------------------------------------------------------------------------------------
//                A single transition function for both live observations and offline replay
// ------------------------------------------------------------------------------------------------

function updateField<F extends string>(
  previous: Field<F>, spec: ControlFieldSpec, fact: Extract<Fact<F>, { field: F }>,
): Field<F> {
  if (previous.outcome === 'mismatch') return previous;
  if (fact.kind === 'conflict') return Object.freeze({ ...previous, outcome: 'mismatch', reason: 'conflict' });
  if (!Object.hasOwn(previous, 'selected')) return previous;
  const matches = 'value' in fact && (spec.matches ?? equal)(previous.selected, fact.value) === true;
  if (!matches) return Object.freeze({ ...previous, outcome: 'mismatch', reason: 'conflict' });
  if (fact.kind !== 'reported' || previous.outcome === 'rejected') return previous;
  return Object.freeze({ ...previous, outcome: 'matched', reason: 'confirmed' });
}

function transition<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, current: ControlReceipt<P, F>, data: Record<string, unknown>,
): ControlReceipt<P, F> {
  const preparing = current.send === 'prepared' && current.cleanup === 'pending';
  const running = current.send === 'dispatched' || current.send === 'uncertain';
  const timing = current.cleanup !== 'pending' ? 'cleanup' : current.terminal ? 'after_terminal'
    : running ? 'during_run' : 'before_input';
  const next = (fact: Fact<F>, changes: Partial<ControlReceipt<P, F>> = {}, detail = false, conflict = false) => {
    const result = {
      ...current, ...changes, revision: current.revision + 1,
      observations: Object.freeze([...current.observations, Object.freeze(fact)]),
    };
    if (detail && (result.observations.length > (conflict ? conflictCount : detailCount)
      || bytes(result) > (conflict ? conflictBytes : detailBytes))) throw new RangeError();
    check(result.observations.length <= collectionLimit);
    return checked(schema, result);
  };

  const kind = data.kind;
  if (kind === 'cleanup') {
    const status = oneOf(data.status, ['owed', 'confirmed']);
    check(current.cleanup === 'pending' || (current.cleanup === 'owed' && status === 'confirmed'));
    return next({ kind, timing, status }, { cleanup: status });
  }
  check(current.launchId !== undefined);
  switch (kind) {
    case 'bind': {
      check(current.send !== 'refused');
      const values = record(data.ids);
      const ids: Record<string, string> = {};
      check(Object.keys(values).length > 0);
      for (const [key, value] of Object.entries(values)) {
        oneOf(key, ['sessionId', 'turnId', 'runId', 'requestId']);
        check(!Object.hasOwn(current.ids, key));
        ids[key] = id(value);
      }
      check(!current.observations.some(event => event.kind === 'child' && event.id === ids.sessionId));
      return next({ kind, timing, ids: Object.freeze(ids) }, { ids: Object.freeze({ ...current.ids, ...ids }) });
    }
    case 'sent':
    case 'reported':
    case 'conflict':
    case 'used': {
      const field = fieldName(schema, data.field);
      const spec = schema.fields[field];
      let fact: Extract<Fact<F>, { field: F }>;
      if (kind === 'sent') {
        check(preparing && !current.overflow);
        const destination = oneOf(data.destination, spec.destinations);
        check(!current.observations.some(event => event.kind === 'sent' && event.field === field && event.destination === destination));
        fact = { kind, timing, field, destination, ...('value' in data ? { value: valueFor(spec, data.value) } : {}) };
      } else {
        check(kind === 'used' ? running || current.send === 'settled'
          : spec.earliest === 'before_input' || (spec.earliest === 'during_run' && (running || current.send === 'settled')));
        const source = oneOf(data.source, spec.sources);
        fact = kind === 'conflict' ? { kind, timing, field, source }
          : { kind, timing, field, source, value: valueFor(spec, data.value) };
      }
      const previous = current.fields.find(entry => entry.field === field) ?? invalid();
      const updated = updateField(previous, spec, fact);
      const conflict = updated !== previous && updated.outcome === 'mismatch';
      if (current.overflow && !conflict) throw new RangeError();
      const fields = current.fields.map(entry => entry === previous ? updated : entry);
      return next(fact, { fields: Object.freeze(fields) }, true, conflict);
    }
    case 'refuse': {
      check(current.send === 'prepared');
      const refusal = reason(schema, data.reason);
      check(refusal.phase === 'open' || refusal.phase === 'send' || refusal.phase === 'prepare' || refusal.phase === 'observe');
      const fields = current.fields.map((entry): Field<F> =>
        entry.field === refusal.field && entry.outcome !== 'mismatch'
          ? Object.freeze({ ...entry, outcome: 'rejected', reason: 'refused' }) : entry);
      return next({ kind, timing, reason: refusal }, { send: 'refused', refusal, fields: Object.freeze(fields) });
    }
    case 'invalidate': {
      check(!current.invalidation);
      const invalidation = reason(schema, data.reason);
      return next({ kind, timing, reason: invalidation }, { invalidation });
    }
    case 'dispatch':
      check(preparing);
      if (current.invalidation) throw new ControlError(current.invalidation.code, 'send', current.invalidation.field);
      if (current.canceled) throw new ControlError('canceled', 'send');
      if (current.overflow) throw new ControlError('incomplete', 'send');
      for (const entry of current.fields) {
        if (entry.outcome === 'mismatch') throw new ControlError('mismatch', 'send', entry.field);
        if (entry.required && !current.observations.some(event => event.kind === 'reported'
          && event.field === entry.field && event.timing === 'before_input')) {
          throw new ControlError('incomplete', 'send', entry.field);
        }
      }
      return next({ kind, timing }, { send: 'dispatched' });
    case 'cancel':
      check(!current.canceled && (running || preparing));
      return next({ kind, timing }, { canceled: true });
    case 'uncertain':
      check(current.send === 'dispatched');
      return next({ kind, timing }, { send: 'uncertain' });
    case 'retry':
      check(running && !current.overflow);
      return next({ kind, timing }, {}, true);
    case 'reroute':
      check(running && !current.overflow);
      return next({ kind, timing, from: id(data.from), to: id(data.to) }, {}, true);
    case 'child': {
      const child = id(data.id);
      check(running && !current.overflow && current.ids.sessionId !== child);
      return next({ kind, timing, id: child }, {}, true);
    }
    case 'settle': {
      check(running);
      const outcome = oneOf(data.outcome, ['completed', 'failed', 'canceled', 'expired']);
      return next({ kind, timing, outcome }, { send: 'settled', terminal: outcome, canceled: current.canceled || outcome === 'canceled' });
    }
    case 'overflow': {
      check(!current.overflow);
      const fields = current.fields.map((entry): Field<F> => entry.outcome === 'mismatch' ? entry
        : Object.freeze({ ...entry, outcome: 'unavailable', reason: 'overflow' }));
      return next({ kind, timing }, { overflow: true, fields: Object.freeze(fields) });
    }
    default: return invalid();
  }
}

// ------------------------------------------------------------------------------------------------
//                Live recording and offline verification
// ------------------------------------------------------------------------------------------------

export function observeReceipt<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, proposal: unknown, beforeDispatch?: () => void,
): ControlReceiptObserver<P, F> {
  let current: ControlReceipt<P, F>;
  try {
    current = initial(schema, record(detached(proposal)));
  } catch {
    return invalid();
  }
  let busy = false;
  function append(event: Record<string, unknown>, sent?: Parameters<ControlReceiptObserver<P, F>['dispatch']>[0]) {
    check(!busy);
    busy = true;
    try {
      const evidence = event.kind === 'reported' || event.kind === 'used' || event.kind === 'conflict';
      const detail = evidence || ['sent', 'retry', 'child', 'reroute'].includes(String(event.kind));
      if (detail && current.overflow && !evidence) return;
      try {
        const data = record(detached(event, 2));
        if ((data.kind === 'cleanup' && current.cleanup === data.status)
          || (data.kind === 'invalidate' && current.invalidation)
          || (data.kind === 'cancel' && current.canceled)
          || (data.kind === 'refuse' && current.send === 'refused')) return;
        let draft = current;
        if (sent) {
          for (const { field, destination, value } of sent) {
            draft = transition(schema, draft, record(detached({ kind: 'sent', field, destination, value }, 2)));
          }
        }
        const next = transition(schema, draft, data);
        // Run all schema callbacks before the one-use reservation. A failed reservation
        // must leave the receipt prepared so the caller can record the exact refusal.
        if (event.kind === 'dispatch') beforeDispatch?.();
        current = next;
      } catch (error) {
        if (!detail || !(error instanceof RangeError)) throw error;
        if (!current.overflow) current = transition(schema, current, { kind: 'overflow' });
      }
    } catch (error) {
      if (error instanceof ControlError && event.kind === 'dispatch') throw error;
      invalid();
    } finally {
      busy = false;
    }
  }

  return Object.freeze<ControlReceiptObserver<P, F>>({
    receipt: () => Object.freeze({ ...current }),
    bind: ids => append({ kind: 'bind', ids }),
    sent: (field, destination, ...args) =>
      append({ kind: 'sent', field, destination, ...(args.length ? { value: args[0] } : {}) }),
    reported: (field, source, value) => append({ kind: 'reported', field, source, value }),
    conflict: (field, source) => append({ kind: 'conflict', field, source }),
    used: (field, source, value) => append({ kind: 'used', field, source, value }),
    refuse: reason => append({ kind: 'refuse', reason }),
    invalidate: reason => append({ kind: 'invalidate', reason }),
    dispatch: sent => append({ kind: 'dispatch' }, sent),
    uncertain: () => append({ kind: 'uncertain' }),
    cancel: () => append({ kind: 'cancel' }),
    retry: () => append({ kind: 'retry' }),
    reroute: (from, to) => append({ kind: 'reroute', from, to }),
    child: id => append({ kind: 'child', id }),
    settle: outcome => append({ kind: 'settle', outcome }),
    cleanup: status => append({ kind: 'cleanup', status }),
  });
}

/** Reconstruct all derived facts, including the complete sorted inventory of inherited fields. */
function rebuild<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, wire: Record<string, unknown>,
): ControlReceipt<P, F> {
  check(Array.isArray(wire.fields) && Array.isArray(wire.observations));
  const selection: Record<string, unknown> = Object.create(null);
  const requireBeforeInput: F[] = [];
  for (const item of wire.fields) {
    const entry = record(item);
    const field = fieldName(schema, entry.field);
    if (Object.hasOwn(entry, 'selected')) selection[field] = entry.selected;
    if (entry.required) requireBeforeInput.push(field);
  }
  const proposal = 'launchId' in wire ? {
    proposalRevision: wire.proposalRevision, launchId: wire.launchId,
    runtime: wire.runtime, selection, requireBeforeInput,
  } : { refusal: wire.refusal };
  let current = initial(schema, proposal);
  for (const item of wire.observations) current = transition(schema, current, record(item));
  check(equal(current, wire));
  return current;
}

/** Choose exactly one provider grammar. A failed validation never retries under a different schema. */
export function replayReceipt<P extends string, F extends string, Previous extends F>(
  schema: ControlReceiptSpec<P, F>, value: unknown, previous?: ControlReceiptSpec<P, Previous>,
): ControlReceipt<P, F> {
  try {
    const wire = record(detached(value));
    check(wire.version === 1 && wire.provider === schema.provider);
    if (wire.schemaRevision === schema.schemaRevision) return rebuild(schema, wire);
    check(previous && previous.provider === schema.provider && wire.schemaRevision === previous.schemaRevision);
    return rebuild(previous, wire);
  } catch {
    return invalid();
  }
}
