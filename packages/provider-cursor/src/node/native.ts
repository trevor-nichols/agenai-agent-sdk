// ------------------------------------------------------------------------------------------------
//                native.ts - One diagnostic and error boundary for Cursor SDK calls
// ------------------------------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentIsoDateTime, type AgentError, type AgentFailureCategory } from '@agen-ai/agent-protocol';
import type { CursorDisplay, CursorDisplayPart } from './display.js';
import { isAgentRuntimeDeliveryRefusal } from '@agen-ai/agent-runtime';
import type { CursorCleanupWait, CursorJoinedWrite, CursorLateReport, CursorWriteWait } from './joinedWrite.js';
import { acquireCursorRejectionGuard, observeCursorApplication } from './rejections.js';
import type { CursorProviderDiagnostic, CursorProviderOptions, CursorSdkModule } from './options.js';

export function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function cursorDeltaUpdate(envelope: unknown) {
  return record(record(envelope).update);
}

const failures = new Map<string, [string, AgentFailureCategory]>([
  ['AuthenticationError', ['cursor_sdk_authentication_failed', 'authentication']],
  ['RateLimitError', ['cursor_sdk_rate_limited', 'rate_limited']],
  ['ConfigurationError', ['cursor_sdk_configuration_invalid', 'invalid_request']],
  ['NetworkError', ['cursor_sdk_network_failed', 'transport']],
  ['AgentNotFoundError', ['cursor_sdk_agent_not_found', 'invalid_request']],
  ['UnsupportedRunOperationError', ['cursor_sdk_run_unsupported', 'invalid_request']],
  ['AgentBusyError', ['cursor_sdk_agent_busy', 'execution_limit']],
]);
const retryAfterCapMs = 2_147_483_647;

export function cursorError(code: string, message: string, category: AgentFailureCategory = 'provider'): AgentError {
  return { code, message, category, recovery: { kind: 'unknown' } };
}

export class CursorFailure extends Error {
  constructor(readonly error: AgentError) {
    super(error.message);
    this.name = 'CursorFailure';
  }
}

function causeText(cause: unknown, errors: unknown): string[] {
  if (cause === undefined && errors === undefined) return [];
  const text: string[] = [];
  const seen = new WeakSet<object>();
  let remaining = 128;
  function visit(value: unknown, depth: number): void {
    if (remaining-- <= 0 || depth > 8) return;
    if (typeof value === 'string') { if (value) text.push(value); return; }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    try {
      for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
        if (remaining <= 0) break;
        if (key !== 'stack' && 'value' in property) {
          visit(property.value, depth + 1);
        }
      }
    } catch { /* Some native errors carry objects that cannot be inspected. */ }
  }
  visit(cause, 0);
  visit(errors, 0);
  return text;
}

export type CursorErrorText = { readonly message: string | undefined; readonly causes: readonly string[] };

export function isCursorTransportFailure(cause: unknown): boolean {
  if (cause instanceof CursorFailure) return cause.error.category === 'transport';
  if (!(cause instanceof Error)) return false;
  const code = record(cause).code;
  return cause.name === 'NetworkError' || cause.name === 'ConnectError'
    || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT';
}

export function cursorErrorText(error: unknown): CursorErrorText {
  const native = record(error);
  const message = error instanceof Error ? error.message : string(native.message) ?? string(error);
  const cause = error instanceof Error ? error.cause : native.cause;
  const errors = error instanceof AggregateError ? error.errors : native.errors;
  return { message, causes: causeText(cause, errors) };
}

export function renderCursorErrorText(display: CursorDisplay, field: string, text: CursorErrorText) {
  const parts = [display.memo(field, text.message)?.part(),
    ...text.causes.map((value) => display.memo(`${field}.cause`, value)?.part())]
    .filter((part): part is CursorDisplayPart => part !== undefined);
  return display.compose(parts, { limit: 4_000, trim: true });
}

export function createCursorNative(options: CursorProviderOptions, display: CursorDisplay) {
  const diagnostic = (reasonCode: string, fieldPath?: string) => {
    const shown = display.unchangedNativeValue(fieldPath)?.text;
    const entry: CursorProviderDiagnostic = { reasonCode, exitCode: null, signal: null, stderrBytes: 0,
      ...(shown === undefined ? {} : { fieldPath: shown }) };
    observeCursorApplication(() => options.onDiagnostic?.(entry), () => {
      if (fieldPath !== 'onDiagnostic') applicationFailure('onDiagnostic');
    });
  };
  const applicationFailure = (field: string) => diagnostic(
    field === 'onOutput' ? 'cursor_application_output_failed' : 'cursor_application_callback_failed', field);
  const guard = acquireCursorRejectionGuard(diagnostic);
  const reported = new Set<string>();
  const reportedFields = new Set<string>();
  type OwnedWrite = { write: CursorJoinedWrite; stop: boolean };
  const sentCalls = new Map<Promise<void>, OwnedWrite | undefined>();
  const disposalAudiences = new Set<(owned: OwnedWrite) => void>();

  function own(work: Promise<unknown>, owned?: OwnedWrite) {
    const pending = work.then(() => undefined, () => undefined);
    sentCalls.set(pending, owned);
    if (owned) for (const observe of disposalAudiences) observe(owned);
    void pending.then(() => { sentCalls.delete(pending); });
  }

  return {
    diagnostic, applicationFailure,
    acknowledge(field: string, observer: () => void) {
      observeCursorApplication(observer, (cause, synchronous) => {
        if (!isAgentRuntimeDeliveryRefusal(cause)) applicationFailure(field);
        else if (synchronous) throw cause;
      });
    },
    // The installed release's source of shell output text, set once the release is known.
    shellSource: 'identified' as 'identified' | 'callback',
    dispatch<T>(operation: string, nativeName: string, action: () => T | Promise<T>, write: CursorJoinedWrite, options?: {
      outcome?: Promise<'completed' | 'failed' | 'canceled' | 'expired'>;
      uncertainOnTransportFailure?: boolean;
      isCancellation?: (cause: unknown) => boolean;
    }): Promise<T> {
      const sent = Promise.withResolvers<T>();
      const notification = (status: 'completed' | 'failed' | 'canceled' | 'expired' | 'unconfirmed'): CursorLateReport =>
        Object.assign(() => { diagnostic(`cursor_unawaited_call_${status}`, nativeName); }, { failed: status === 'failed' });
      const answer = sent.promise.then(() => 'completed' as const, (cause: unknown) =>
        options?.uncertainOnTransportFailure && isCursorTransportFailure(cause) ? 'unconfirmed' as const : 'failed' as const,
      ).then(status => options?.outcome ? options.outcome.then(notification, () => notification('failed')) : notification(status));
      // A login reserves terminal delivery for its progress reader or its diagnostic.
      own(answer, nativeName === 'auth.login' ? undefined : { write, stop: false });
      write.register(answer);
      try { sent.resolve(guard.run(action)); } catch (cause) { sent.reject(cause); }
      return sent.promise.catch((cause: unknown) => {
        if (options?.isCancellation?.(cause)) throw cause;
        throw this.failure(cause, operation, !write.abandoned);
      });
    },
    sent: () => sentCalls.keys(),
    trackStop: (work: Promise<unknown>, write: CursorJoinedWrite) => own(work, { write, stop: true }),
    // A close attempt's own writes stay in disposal's reach until the attempt settles, as a second close joins them,
    // unless every caller of the close left before disposal came.
    trackClose: (work: Promise<unknown>, write: CursorJoinedWrite) => own(work, { write, stop: false }),
    joinSentWrites() {
      const waiting = new Map<CursorJoinedWrite, CursorWriteWait>();
      // Teardown takes over a call whose callers still wait, and joins a run's stop and a call no caller waits for
      // as one of its owners, reporting one that every owner left without receiving. Calls whose callers left first
      // keep their late report.
      const cleanup: CursorCleanupWait = { kind: 'disposal', offer: report => report() };
      const observe = ({ write, stop }: OwnedWrite) => {
        if (!waiting.has(write) && (stop || !write.abandoned)) waiting.set(write, write.enter(stop || !write.waiting ? cleanup : undefined));
      };
      disposalAudiences.add(observe);
      for (const write of sentCalls.values()) if (write) observe(write);
      return (departed: boolean) => {
        disposalAudiences.delete(observe);
        for (const waiter of waiting.values()) {
          if (departed) waiter.depart();
          else waiter.receive();
        }
        waiting.clear();
      };
    },
    diagnosticOnce(reason: string) {
      if (reported.has(reason)) return;
      reported.add(reason);
      diagnostic(reason);
    },
    unknownField(path: string) {
      if (reportedFields.has(path)) return;
      reportedFields.add(path);
      diagnostic('cursor_native_field_unknown', path);
    },
    release: guard.release,
    async invoke<T>(action: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      return guard.run(action);
    },
    failure(error: unknown, operation: string, report = true): CursorFailure {
      if (error instanceof CursorFailure) return error;
      const native = record(error);
      const [code, category] = native.code === 'plan_required'
        ? ['cursor_sdk_plan_required', 'permission'] as const
        : isCursorTransportFailure(error) ? ['cursor_sdk_network_failed', 'transport'] as const
        : failures.get(error instanceof Error ? error.name : String(native.name))
          ?? ['cursor_sdk_unknown_error', 'provider'];
      if (report) diagnostic(code);
      const message = renderCursorErrorText(display, 'error.message', cursorErrorText(error));
      const failure = cursorError(code, message.text || `Cursor ${operation} failed.`, category);
      // Since 1.5.0 a rate-limit error may say how long to wait; a wait past the SDK's own
      // timer cap is no usable hint.
      const wait = code === 'cursor_sdk_rate_limited' ? native.retryAfterMs : undefined;
      return new CursorFailure(typeof wait === 'number' && wait >= 0 && wait <= retryAfterCapMs
        ? { ...failure, recovery: { kind: 'retry', notBefore: parseAgentIsoDateTime(new Date(Date.now() + Math.ceil(wait)).toISOString()) } } : failure);
    },
    async call<T>(operation: string, action: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      try {
        return await this.invoke(action, signal);
      }
      catch (error) {
        if (signal?.aborted) throw new CursorFailure(cursorError('cursor_operation_aborted', 'The Cursor operation was aborted.'));
        throw this.failure(error, operation);
      }
    },
  };
}

export type CursorNative = ReturnType<typeof createCursorNative>;

// An injected module's release comes from its `version` export, or from the installed package's
// manifest when the injected module is that package's own module instance.
export async function installedCursorVersion(sdk: CursorSdkModule, custom: boolean): Promise<string | undefined> {
  const version = sdk.version;
  if (version !== undefined) return string(version);
  if (custom && !(Object.prototype.toString.call(sdk) === '[object Module]'
    && await import('@cursor/sdk').then((installed) => installed === sdk, () => false))) return undefined;
  let directory = dirname(fileURLToPath(import.meta.resolve('@cursor/sdk')));
  while (true) {
    try {
      const manifest = record(JSON.parse(await readFile(`${directory}/package.json`, 'utf8')));
      if (manifest.name === '@cursor/sdk') return string(manifest.version);
    } catch (error) {
      if (record(error).code !== 'ENOENT') throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
