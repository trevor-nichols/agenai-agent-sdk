// ------------------------------------------------------------------------------------------------
//                toolStatus.ts - Accumulate independent native tool outcome evidence
// ------------------------------------------------------------------------------------------------

import { record } from './native.js';

const abortReasons = new Set<unknown>([1, 2, 'USER_ABORT', 'TIMEOUT']);
const confirmedOom = new Set<unknown>([1, 2, 'COMMAND_KILLED', 'COMMAND_FAILED']);

export function nativeToolPayload(raw: unknown) {
  return record(record(raw).value);
}

export function createCursorToolEvidence() {
  let terminal = false;
  let positive = false;
  let failure = false;
  let exitCode: number | undefined;
  let signal: string | undefined;
  let cwd: string | undefined;
  let durationMs: number | undefined;
  let message: unknown;
  let detail: unknown;

  function observeCode(code: unknown) {
    if (typeof code !== 'number' || !Number.isSafeInteger(code)) return;
    if (exitCode === undefined || exitCode === 0) exitCode = code;
    failure ||= code !== 0;
  }

  function shellExit(raw: unknown) {
    const exit = record(raw);
    if (typeof exit.code === 'number' && exit.code >= 0 && exit.code <= 0xffff_ffff) observeCode(exit.code);
    if (typeof exit.cwd === 'string' && exit.cwd) cwd = exit.cwd;
    if (typeof exit.localExecutionTimeMs === 'number' && Number.isSafeInteger(exit.localExecutionTimeMs)
      && exit.localExecutionTimeMs >= 0) durationMs = exit.localExecutionTimeMs;
    failure ||= exit.aborted === true || abortReasons.has(exit.abortReason) || confirmedOom.has(record(exit.oomKill).kind);
  }

  return {
    observe(phase: unknown, raw: unknown, kind: string) {
      const result = record(raw);
      const payload = nativeToolPayload(raw);
      const status = result.status;
      const failed = phase === 'error' || status === 'error' || (kind === 'mcp' && payload.isError === true);
      terminal ||= phase === 'completed' || phase === 'error' || (phase !== 'running' && phase !== 'pending' && status !== undefined);
      failure ||= failed;
      if (kind === 'shell') {
        observeCode(payload.exitCode);
        if (typeof payload.signal === 'string' && payload.signal) {
          signal ??= payload.signal;
          failure = true;
        }
      }
      detail ??= result.error;
      if (failed) message ??= result.error;

      const wrapped = result.value !== null && typeof result.value === 'object';
      const validShell = kind !== 'shell' ||
        ((payload.exitCode === undefined || (typeof payload.exitCode === 'number' && Number.isSafeInteger(payload.exitCode)))
          && (payload.signal === undefined || typeof payload.signal === 'string'));
      const validMcp = kind !== 'mcp' || payload.isError === undefined || typeof payload.isError === 'boolean';
      positive ||= phase === 'completed' && status === 'success' && wrapped && validShell && validMcp;
    },
    shellExit,
    get exitCode() { return exitCode; },
    get cwd() { return cwd; },
    get durationMs() { return durationMs; },
    get signal() { return signal; },
    get error() { return message ?? detail; },
    get terminal() { return terminal; },
    get failed() { return failure; },
    outcome(atTeardown = false): 'completed' | 'failed' | undefined {
      if (failure) return 'failed';
      if (positive) return 'completed';
      return atTeardown ? 'failed' : undefined;
    },
  };
}
