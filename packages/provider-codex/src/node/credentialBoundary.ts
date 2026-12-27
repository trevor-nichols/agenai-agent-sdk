// ------------------------------------------------------------------------------------------------
//                credentialBoundary.ts - What a Codex instance hands the application, without its credentials - Dependencies: credentials
// ------------------------------------------------------------------------------------------------

import type { AgentProviderRefs } from '@agen-ai/agent-protocol';

import { AGENT_PROVIDER_DATA_BYTES_LIMIT_MAX, createAgentEventOutput, createAgentProviderRequestContext, createBoundedAgentProviderData,
  isAgentRuntimeDeliveryRefusal, type AgentProviderEventOutput, type AgentProviderRequestContext } from '@agen-ai/agent-runtime';

import { codexCollaborationCredentialWarning, observeCodexCollaborationWording, publishCodexCollaborationNode } from './collaborationPublication.js';
import { callCodexApplication, invokeCodexCallback, notifyCodexObserver } from './applicationCallbacks.js';
import type { CodexCredentialSet } from './credentials.js';
import { codexFailureWithoutExit } from './diagnostics.js';
import type { CodexProviderOptions } from './options.js';
import { codexMemberShape, codexProtocolFieldName, codexProtocolMember, type CodexPublicationShape } from './publicationFields.js';
import { CODEX_OUTPUT_CAN_PUBLISH } from './turn/closeOutput.js';
import { publishCodexTurnSelection } from './turn/selectionPublication.js';

const VOID_OBSERVERS = new Set<PropertyKey>(['onBindingCreated', 'onProviderExecutionStarted']);
const OPTIONAL_REFERENCE_OMITTED = 'codex_credential_optional_reference_omitted';
const projectedFields = new WeakMap<object, Map<string, readonly string[]>>();

/** A projected field has already resolved prefixes against its full native and public views. */
export function markCodexFieldProjection(value: object, fields: readonly string[], resolved: readonly string[]): void {
  if (fields.length === 0) return;
  let marked = projectedFields.get(value);
  if (!marked) {
    marked = new Map();
    projectedFields.set(value, marked);
  }
  for (const field of fields) marked.set(field, resolved);
}

/** Mappers have already settled their display and evidence strings against this credential set. */
export function markCodexProjectedTextTree(value: unknown, resolved: readonly string[], unprojected?: string): void {
  if (value === null || typeof value !== 'object') return;
  const fields: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === unprojected) continue;
    if (typeof child === 'string' || Array.isArray(child)) fields.push(key);
    markCodexProjectedTextTree(child, resolved);
  }
  markCodexFieldProjection(value, fields, resolved);
}
/** Published correlation metadata is optional. Native answers use the complete private request. */
export function fitCodexRequestContext(value: Record<string, unknown>): AgentProviderRequestContext {
  const { version, providerResponseId } = value;
  for (const candidate of [value, { version, providerResponseId }]) {
    try { return createAgentProviderRequestContext(candidate); }
    catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    }
  }
  return createAgentProviderRequestContext({ version: 1 });
}

type Callable = (...args: unknown[]) => unknown;

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isThenable(value: object): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown }).then === 'function';
}

function isAsyncIterable(value: object): value is AsyncIterable<unknown> {
  return typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function';
}

export interface CodexCredentialBoundary {
  /** A value the instance returns: credential text replaced, and every callable, promise, stream and error covered. */
  readonly outbound: <T>(value: T) => T;
  /** A value the application gives the instance: its callbacks receive outbound values. */
  readonly inbound: <T>(value: T) => T;
  /** A failure the instance throws, with its texts replaced in place so its class and fields stay. */
  readonly error: (error: unknown) => unknown;
}

export function createCodexCredentialBoundary(credentials: CodexCredentialSet, onDiagnostic?: CodexProviderOptions['onDiagnostic']): CodexCredentialBoundary {
  const observeCollaboration = observeCodexCollaborationWording(credentials, (diagnostic) =>
    notifyCodexObserver(() => onDiagnostic?.(diagnostic)));

  const exactCredential = (value: unknown): boolean =>
    typeof value === 'string' && credentials.values().includes(value);

  // The application must hand the published anchor back to fork or resume.
  const omitReference = ([key, value]: readonly [string, unknown]): boolean =>
    key !== 'historyAnchor' && exactCredential(value);

  function guardedReferences(refs: AgentProviderRefs): AgentProviderRefs | undefined {
    const kept = Object.entries(refs).filter((entry) => entry[1] !== undefined && !omitReference(entry));
    return kept.length === 0 ? undefined : copiedObject(refs, kept) as AgentProviderRefs;
  }

  function omittedEventReferences(value: unknown): string[] {
    if (value === null || typeof value !== 'object' || !('kind' in value) || value.kind !== 'event') return [];
    const { event } = value as AgentProviderEventOutput;
    return Object.entries(event.providerRefs ?? {}).filter(omitReference).map(([key]) => key);
  }

  function reportOmission(): void {
    notifyCodexObserver(() => onDiagnostic?.(codexFailureWithoutExit(OPTIONAL_REFERENCE_OMITTED)));
  }

  function error(failure: unknown, seen = new Set<object>()): unknown {
    if (!(failure instanceof Error)) return data(failure, seen);
    if (seen.has(failure)) return failure;
    seen.add(failure);
    try {
      if (typeof failure.stack === 'string' && credentials.exposes(failure.stack)) failure.stack = credentials.withoutExposed(failure.stack);
    } catch {
      // A stack that cannot be rewritten is left out instead.
      Reflect.deleteProperty(failure, 'stack');
    }
    for (const key of Object.getOwnPropertyNames(failure)) {
      if (key === 'stack' || key === 'name' || (key !== 'cause' && codexProtocolMember(key, failure, 'protocol'))) continue;
      const descriptor = Object.getOwnPropertyDescriptor(failure, key);
      if (!descriptor || !('value' in descriptor) || !descriptor.writable) continue;
      const value: unknown = descriptor.value;
      const next = data(value, seen);
      if (next !== value) Object.defineProperty(failure, key, { ...descriptor, value: next });
    }
    return failure;
  }

  /** Error fields carry no round-trip identities, so every string in them is replaced. */
  function data(value: unknown, seen: Set<object>): unknown {
    if (typeof value === 'string') return credentials.withoutExposed(value);
    if (value instanceof Error) return error(value, seen);
    if (Array.isArray(value)) return copied(value, value.map((entry) => data(entry, seen)));
    if (value !== null && typeof value === 'object' && isPlainObject(value)) {
      return copiedObject(value, Object.entries(value).map(([key, entry]) => [key, data(entry, seen)] as const));
    }
    return value;
  }

  function callable(fn: Callable, self: unknown, argument: (value: unknown) => unknown, result: (value: unknown) => unknown, application = false): Callable {
    return function published(...args: unknown[]) {
      let value: unknown;
      try {
        const invoke = () => fn.apply(self, args.map((entry) => argument(entry)));
        value = application ? callCodexApplication(invoke) : invoke();
      } catch (failure) {
        throw error(failure);
      }
      return result(value);
    };
  }

  function iterator(source: AsyncIterator<unknown> & { [CODEX_OUTPUT_CAN_PUBLISH]?: () => boolean }): AsyncIterableIterator<unknown> {
    const pending: ({ result: IteratorResult<unknown>; warned?: boolean } | { failure: unknown })[] = [];
    let afterStart: AgentProviderEventOutput | undefined;
    const canPublish = source[CODEX_OUTPUT_CAN_PUBLISH] ?? (() => true);
    async function finish(next: () => Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown>> {
      pending.length = 0;
      afterStart = undefined;
      try {
        const result = await next();
        return { done: result.done === true, value: outbound(result.value) };
      } catch (failure) {
        throw error(failure);
      }
    }
    async function step(next: () => Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown>> {
      if (!canPublish()) return finish(next);
      if (afterStart) {
        const value = afterStart;
        afterStart = undefined;
        return { done: false, value };
      }
      try {
        if (pending.length === 0) pending.push({ result: await next() });
      } catch (failure) {
        pending.push({ failure });
      }
      const head = pending[0]!;
      if ('failure' in head) {
        pending.shift();
        throw error(head.failure);
      }
      const { result } = head;
      if (!result.done && !canPublish()) return finish(next);
      const affected = result.done || head.warned ? [] : omittedEventReferences(result.value);
      if (affected.length > 0) {
        head.warned = true;
        const { event } = result.value as AgentProviderEventOutput;
        const value = createAgentEventOutput({
          protocolVersion: event.protocolVersion, sessionId: event.sessionId, turnId: event.turnId, occurredAt: event.occurredAt,
          type: 'runtime.warning',
          payload: {
            code: OPTIONAL_REFERENCE_OMITTED, message: 'Omitted an optional Codex reference that equals a protected value.',
            context: { operation: affected.join(', '), component: 'codex_app_server' },
          },
        });
        if (event.type !== 'turn.started') return { done: false, value };
        afterStart = value;
      }
      const warning = !result.done && codexCollaborationCredentialWarning(result.value, guardedReferences);
      if (warning) return { done: false, value: warning };
      const guarded = outbound(result.value);
      if (!result.done && !canPublish()) return finish(next);
      pending.shift();
      return { done: result.done === true, value: guarded };
    }
    return {
      next: (...args: [] | [unknown]) => step(() => source.next(...args)),
      return: (value?: unknown) => finish(async () => source.return ? source.return(value) : { done: true, value }),
      throw: (failure?: unknown) => finish(async () => {
        if (source.throw) return source.throw(failure);
        throw failure;
      }),
      [Symbol.asyncIterator]() { return this; },
    };
  }

  function iterable(source: AsyncIterable<unknown> & Partial<AsyncIterator<unknown>>): AsyncIterable<unknown> {
    if (typeof source.next === 'function') return iterator(source as AsyncIterableIterator<unknown>);
    return { [Symbol.asyncIterator]: () => iterator(source[Symbol.asyncIterator]()) };
  }

  function outbound(value: unknown, preserve = false, resolved?: readonly string[], shape: CodexPublicationShape = 'protocol'): unknown {
    if (typeof value === 'string') return preserve ? value : credentials.withoutExposed(value, resolved);
    if (typeof value === 'function') return callable(value as Callable, undefined, inbound, (result) => outbound(result));
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Error) return error(value);
    if (isThenable(value)) return Promise.resolve(value).then((settled) => outbound(settled, preserve, resolved, shape), (failure: unknown) => { throw error(failure); });
    if (Array.isArray(value)) {
      const projections = projectedFields.get(value);
      return copied(value, value.map((entry, index) => {
        const key = String(index);
        return outbound(entry, preserve || codexProtocolMember(key, value, shape), projections?.get(key) ?? resolved, shape);
      }));
    }
    if (!isPlainObject(value)) return isAsyncIterable(value) ? iterable(value) : value;
    return publishCodexCollaborationNode(value, credentials, observeCollaboration, (candidate, settled) => {
      if (settled) markCodexProjectedTextTree(candidate, settled);
      return outboundObject(candidate, shape);
    });
  }

  function guardedKey(key: string, owner: object, keys: Set<PropertyKey>): string {
    if (codexProtocolFieldName(key, owner)) return key;
    const replaced = credentials.withoutExposed(key, credentials.values());
    if (replaced === key) return key;
    let candidate = replaced;
    for (let suffix = 2; keys.has(candidate); suffix++) candidate = `${replaced} (${suffix})`;
    keys.add(candidate);
    return candidate;
  }

  function outboundObject(value: object, shape: CodexPublicationShape): object {
    const names = Reflect.ownKeys(value);
    const nativeKeys = shape === 'native' ? new Set(names) : undefined;
    const published = copiedObject(value, names.flatMap((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable) return [];
      const entry: unknown = descriptor.get ? descriptor.get.call(value) : descriptor.value;
      const preserve = typeof key === 'string' && codexProtocolMember(key, value, shape);
      if (key === 'evidence' && entry && typeof entry === 'object') {
        const selection = publishCodexTurnSelection(entry);
        if (selection) return [[key, selection] as const];
      }
      if (shape === 'protocol' && key === 'providerRefs' && entry && typeof entry === 'object') {
        const refs = guardedReferences(entry as AgentProviderRefs);
        return refs ? [[key, refs] as const] : [];
      }
      if ((shape === 'request_context' && key === 'providerResponseId'
        || shape === 'protocol' && key === 'providerLoginId') && exactCredential(entry)) {
        // Event refs are handled separately on the stream. These optional fields belong to non-event metadata.
        reportOmission();
        return [];
      }
      if (key === 'requestContext' && entry !== null && typeof entry === 'object' && isBoundedData(entry)
        && 'kind' in value && value.kind === 'event' && 'event' in value) {
        const guarded = outbound(entry.data, false, undefined, 'request_context');
        return [[key, guarded === entry.data ? entry : fitCodexRequestContext(
          guarded !== null && typeof guarded === 'object' && isPlainObject(guarded) ? guarded as Record<string, unknown> : {},
        )] as const];
      }
      return [[typeof key === 'string' && nativeKeys ? guardedKey(key, value, nativeKeys) : key, typeof entry === 'function'
        ? callable(entry as Callable, value, inbound, (result) => outbound(result))
        : outbound(entry, preserve,
          typeof key === 'string' && !preserve ? projectedFields.get(value)?.get(key) : undefined,
          codexMemberShape(key, value, shape))] as const];
    }));
    return published !== value && isBoundedData(value) ? rebounded(published as BoundedData)
      : published;
  }

  /** An application callback: what the provider passes it is published, what it returns goes back unchanged. */
  function callback(fn: Callable, self: unknown, key?: PropertyKey): Callable {
    const published = callable(fn, self, (argument) => {
      if (key === 'onOutput' && omittedEventReferences(argument).length > 0) reportOmission();
      return outbound(argument);
    }, (result) => result, true);
    if (key === undefined || (!VOID_OBSERVERS.has(key) && key !== 'onOutput')) return published;
    const report = (failure: unknown) => {
      // A delivery the runtime itself declined is never the application's failure; a declined output ends that delivery.
      if (isAgentRuntimeDeliveryRefusal(failure)) {
        if (key === 'onOutput') throw failure;
        return;
      }
      notifyCodexObserver(() => onDiagnostic?.({
        ...codexFailureWithoutExit('codex_application_callback_failed'), operation: String(key),
      }));
    };
    return (...args: unknown[]) => {
      const result = invokeCodexCallback(() => published(...args), report);
      return key === 'onOutput' ? result : undefined;
    };
  }

  function inbound(value: unknown): unknown {
    if (typeof value === 'function') return callback(value as Callable, undefined);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return copied(value, value.map((entry) => inbound(entry)));
    if (!isPlainObject(value)) return value;
    return copiedObject(value, Reflect.ownKeys(value).flatMap((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable) return [];
      const entry: unknown = descriptor.get ? descriptor.get.call(value) : descriptor.value;
      return [[key, typeof entry === 'function' ? callback(entry as Callable, value, key) : inbound(entry)] as const];
    }));
  }

  return Object.freeze({
    outbound: <T>(value: T) => outbound(value) as T,
    inbound: <T>(value: T) => inbound(value) as T,
    error: (failure: unknown) => error(failure),
  });
}

type BoundedData = Readonly<{ data: unknown; dataBytes: number; truncated: boolean; redacted: true }> & Readonly<Record<string, unknown>>;

/** Provider data and evidence count the bytes of their data, which a replacement changes. */
function isBoundedData(value: object): value is BoundedData {
  const candidate = value as Partial<BoundedData>;
  return 'data' in candidate && typeof candidate.dataBytes === 'number' && typeof candidate.truncated === 'boolean' && candidate.redacted === true;
}

function rebounded(value: BoundedData): object {
  const { data, dataBytes, originalDataBytes: _original, truncated: _truncated, truncationReason, redacted: _redacted, ...rest } = value;
  const limit = Math.min(AGENT_PROVIDER_DATA_BYTES_LIMIT_MAX, Math.max(256, dataBytes * 2));
  const bounded = createBoundedAgentProviderData(data, limit);
  if (truncationReason === 'structural_limit_exceeded' || truncationReason === 'byte_and_structural_limits_exceeded') {
    return Object.freeze({ ...rest, ...bounded, originalDataBytes: null, truncated: true,
      truncationReason: truncationReason === 'byte_and_structural_limits_exceeded' || bounded.truncated
        && bounded.truncationReason !== 'structural_limit_exceeded' ? 'byte_and_structural_limits_exceeded' : 'structural_limit_exceeded' });
  }
  return Object.freeze({ ...rest, ...bounded });
}

/** The original when nothing changed, so validated and frozen values keep their identity. */
function copied(original: readonly unknown[], entries: readonly unknown[]): unknown {
  if (entries.every((entry, index) => entry === original[index])) return original;
  return Object.isFrozen(original) ? Object.freeze([...entries]) : [...entries];
}

function copiedObject(original: object, entries: readonly (readonly [PropertyKey, unknown])[]): object {
  const current = original as Record<PropertyKey, unknown>;
  const changed = entries.length !== Reflect.ownKeys(original).length || entries.some(([key, entry]) => entry !== current[key]);
  if (!changed) return original;
  const copy: Record<PropertyKey, unknown> = Object.getPrototypeOf(original) === null ? Object.create(null) as Record<PropertyKey, unknown> : {};
  for (const [key, entry] of entries) Object.defineProperty(copy, key, { value: entry, enumerable: true, writable: true, configurable: true });
  return Object.isFrozen(original) ? Object.freeze(copy) : copy;
}
