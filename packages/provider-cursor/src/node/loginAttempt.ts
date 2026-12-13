import type { AgentError } from '@agen-ai/agent-protocol';
import { createAgentAuthenticationOutput, parseAgentProviderTechnicalId,
  type AgentProviderAuthenticationStartInput, type AgentProviderOperationResult, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createCursorJoinedWrite, type CursorWriteWait } from './joinedWrite.js';

type Read = PromiseWithResolvers<IteratorResult<AgentProviderOutput>>;
type Reader =
  | { kind: 'departed' }
  | { kind: 'delivered' }
  | { kind: 'unclaimed'; wait: CursorWriteWait }
  | { kind: 'idle'; wait: CursorWriteWait }
  | { kind: 'reading'; wait: CursorWriteWait; reads: Read[] };
type Progress =
  | { kind: 'running' }
  | { kind: 'settled'; terminal: AgentProviderOutput };
export type CursorLoginOutcome =
  | { status: 'completed' | 'canceled' }
  | { status: 'expired' }
  | { status: 'failed'; error: AgentError };

const end = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
export const loginExpired = Symbol('Cursor login expired');

export function createCursorLoginAttempt(input: AgentProviderAuthenticationStartInput, providerLoginId: string) {
  const attemptId = parseAgentProviderTechnicalId(input.attemptId, 'authentication attemptId');
  const controller = new AbortController();
  const settlement = Promise.withResolvers<CursorLoginOutcome>();
  const write = createCursorJoinedWrite();
  const progress: AgentProviderOutput[] = [];
  let sdk: Progress = { kind: 'running' };
  let reader: Reader = { kind: 'unclaimed', wait: write.enter() };

  function stop(reason?: unknown) {
    if (sdk.kind === 'settled') return;
    if (!write.dispatched) write.unsent({ status: 'canceled' });
    controller.abort(reason);
  }

  function depart() {
    if (reader.kind === 'departed' || reader.kind === 'delivered') return;
    const departing = reader;
    reader = { kind: 'departed' };
    input.signal?.removeEventListener('abort', abortParent);
    progress.length = 0;
    if (departing.kind === 'reading') for (const read of departing.reads) read.resolve(end());
    departing.wait.depart();
  }

  function abortParent() {
    // An outstanding next() still owns the result when the start signal stops the SDK.
    if (reader.kind !== 'reading') depart();
    stop(input.signal?.reason);
  }

  function deliver() {
    if (reader.kind !== 'reading') return;
    const { wait, reads } = reader;
    for (let read = reads[0]; read; read = reads[0]) {
      const value = progress.shift();
      if (value) {
        reads.shift();
        read.resolve({ done: false, value });
        continue;
      }
      if (sdk.kind === 'running') return;
      reader = { kind: 'delivered' };
      input.signal?.removeEventListener('abort', abortParent);
      wait.receive();
      read.resolve({ done: false, value: sdk.terminal });
      for (const queued of reads.slice(1)) queued.resolve(end());
      return;
    }
    reader = { kind: 'idle', wait };
  }

  function releaseReader() {
    if (reader.kind === 'idle' || reader.kind === 'reading') {
      depart();
      stop();
    }
  }

  const iterator: AsyncIterator<AgentProviderOutput> = {
    next() {
      if (reader.kind !== 'idle' && reader.kind !== 'reading') return Promise.resolve(end());
      const read = Promise.withResolvers<IteratorResult<AgentProviderOutput>>();
      if (reader.kind === 'idle') reader = { kind: 'reading', wait: reader.wait, reads: [] };
      reader.reads.push(read);
      deliver();
      return read.promise;
    },
    return() {
      releaseReader();
      return Promise.resolve(end());
    },
    throw(cause?: unknown) {
      releaseReader();
      return Promise.reject(cause);
    },
  };
  const outputs: AsyncIterable<AgentProviderOutput> = {
    [Symbol.asyncIterator]() {
      if (reader.kind === 'unclaimed') reader = { kind: 'idle', wait: reader.wait };
      return iterator;
    },
  };

  const deadline = input.deadlineAt === undefined ? undefined : Date.parse(input.deadlineAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A timer's delay is capped, so a deadline past the cap re-arms until it arrives.
  const expireAt = (at: number) => {
    const wait = at - Date.now();
    if (wait <= 0) stop(loginExpired);
    else timer = setTimeout(() => expireAt(at), Math.min(wait, 2_147_483_647));
  };
  if (deadline !== undefined) expireAt(deadline);
  if (input.signal?.aborted) stop(input.signal.reason);
  else input.signal?.addEventListener('abort', abortParent, { once: true });

  return {
    attemptId,
    providerLoginId,
    signal: controller.signal,
    stop,
    write,
    done: settlement.promise,
    // The cancel receipt acknowledges only the request to stop the login.
    cancelSettled: settlement.promise.then((): AgentProviderOperationResult => ({
      status: write.dispatched ? 'completed' : 'canceled',
    })),
    outputs,
    publish(output: AgentProviderOutput) {
      if (sdk.kind === 'settled' || reader.kind === 'departed') return;
      progress.push(output);
      deliver();
    },
    finish(outcome: CursorLoginOutcome) {
      const terminal = createAgentAuthenticationOutput({
        attemptId, providerLoginId, ...outcome, occurredAt: new Date().toISOString(),
      });
      sdk = { kind: 'settled', terminal };
      if (timer !== undefined) clearTimeout(timer);
      deliver();
      settlement.resolve(outcome);
    },
  };
}
