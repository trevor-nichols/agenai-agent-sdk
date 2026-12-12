// ------------------------------------------------------------------------------------------------
//                sent.ts - Every request the provider sends Claude Code, through one primitive (checklist 7)
// ------------------------------------------------------------------------------------------------
// A control request handed to Claude Code is owned from then on: it is owed in the instance's ledger, and settles only by Claude's
// own answer (its error answer, `control_request_failed`, is a refusal), attributable native evidence or Claude Code's observed exit.
// A closed pipe or other transport error is no answer. The session's control methods are reachable only through `send` (the connection's query offers its
// reads alone), so the typecheck is the census of what sends. A caller waits through `waitForClaudeCodeCaller`: its abort ends only its
// own wait. The native receipt stays registered even if the application receives an unconfirmed outcome. The operation's
// ownership decides whether native settlement produces a late diagnostic.

import { ownClaudeCodeReceipt, type ClaudeCodeWriteOwners } from './callerWait.js';
import type { ClaudeCodeQuery, ClaudeCodeQueryExtensions, NativeRecord } from '../sdk/contracts.js';

/** Claude Code's control methods: what changes the session (a mode, a model, a turn, a subagent, queued input). */
export type ClaudeCodeControlName = 'setPermissionMode' | 'setModel' | 'applyFlagSettings' | 'interrupt' | 'stopTask';
export type ClaudeCodeControl = Pick<ClaudeCodeQuery, Exclude<ClaudeCodeControlName, 'interrupt'>> & Pick<ClaudeCodeQueryExtensions, 'interrupt'> & Partial<Pick<ClaudeCodeQueryExtensions, 'cancelAsyncMessage'>>;
/** What the rest of the session may call on Claude Code's query: its reads. */
export type ClaudeCodeQueryReads = Omit<ClaudeCodeQuery, ClaudeCodeControlName | 'cancelAsyncMessage'>;

export type ClaudeCodeSettled<Value> =
  | Readonly<{ kind: 'answered'; value: Value }>
  | Readonly<{ kind: 'refused'; error: unknown }>
  | Readonly<{ kind: 'unanswered' }>;

/** Claude's own error answer to a control request, as the SDK marks it; any other rejection is no answer. */
export const claudeCodeRefusedByClaude = (error: unknown): boolean => (error as { errorClass?: unknown } | null)?.errorClass === 'control_request_failed';

const outcomeOf = (settled: ClaudeCodeSettled<unknown>): string => settled.kind;

export interface ClaudeCodeSenderInput {
  readonly control: () => ClaudeCodeControl | undefined;
  /** Claude Code's observed exit: its output ended and every process the session started exited. */
  readonly exited: () => Promise<void>;
  readonly report: (operation: string, outcome: string) => void;
  readonly owe?: (name: string, work: Promise<unknown>) => unknown;
}

// Both SDK writes and standalone CLI commands are owned until their native receipt settles.
export function sendClaudeCodeWrite<Value>(operation: string, start: (receipt: PromiseWithResolvers<Value>) => void,
  owe?: ClaudeCodeSenderInput['owe']): Promise<Value> {
  const receipt = Promise.withResolvers<Value>();
  void owe?.(operation, receipt.promise);
  try { start(receipt); } catch (error) { receipt.reject(error); }
  return receipt.promise;
}

export type ClaudeCodeSender = ReturnType<typeof createClaudeCodeSender>;

export function createClaudeCodeSender(input: ClaudeCodeSenderInput) {
  type Pending = { frame(message: NativeRecord): void; exit(): void; withdrawn(id: string): void; settled: Promise<unknown> };
  const pending = new Set<Pending>();
  const initIds = new Set<string>();
  const retries = new Map<string, (owners: ClaudeCodeWriteOwners, report?: ClaudeCodeSenderInput['report']) => void>();
  let observed = false;
  let exited = false;

  function track<Value>(owners: ClaudeCodeWriteOwners, operation: string,
    dispatch: () => Promise<Value> | void,
    effect?: (message: NativeRecord) => { value: Value } | undefined, rejected?: () => void, withdrawal?: { id: string; value: Value }, report = input.report,
    attached = false) {
    let enqueueError: { cause: unknown } | undefined;
    const receipt = sendClaudeCodeWrite<ClaudeCodeSettled<Value>>(operation, ({ promise, resolve }) => {
      ownClaudeCodeReceipt(owners, operation, promise, outcomeOf, report, attached);
      const finish = (result: ClaudeCodeSettled<Value>) => {
        if (pending.delete(entry)) resolve(result);
      };
      const entry: Pending = {
        settled: promise, exit: () => finish({ kind: 'unanswered' }),
        withdrawn(id) {
          if (withdrawal?.id === id) finish({ kind: 'answered', value: withdrawal.value });
        },
        frame(message) {
          const found = effect?.(message);
          if (found) finish({ kind: 'answered', value: found.value });
        },
      };
      pending.add(entry);
      let answer: Promise<Value> | void;
      try { answer = dispatch(); } catch (error) {
        if (effect) {
          finish({ kind: 'unanswered' });
          enqueueError = { cause: error };
          return;
        }
        answer = Promise.reject(error);
      }
      answer?.then((value) => finish({ kind: 'answered', value }), (error: unknown) => {
        if (claudeCodeRefusedByClaude(error)) finish({ kind: 'refused', error });
        else if (pending.has(entry)) rejected?.();
      });
      if (!observed) {
        observed = true;
        void input.exited().then(() => {
          exited = true;
          for (const work of pending) work.exit();
          retries.clear();
        });
      }
      if (exited) entry.exit();
    }, input.owe);
    if (enqueueError) throw enqueueError.cause;
    return receipt;
  }

  /** The SDK matches the control reply. Native frames can settle only the explicitly tracked input below. */
  function send<Value>(owners: ClaudeCodeWriteOwners, operation: string, request: (control: ClaudeCodeControl) => Promise<Value>, rejected?: () => void, report = input.report) {
    const control = input.control();
    if (!control || exited) return undefined;
    return track(owners, operation, () => request(control), undefined, rejected, undefined, report);
  }

  function stop<Value>(owners: ClaudeCodeWriteOwners, operation: string, id: string, request: (control: ClaudeCodeControl) => Promise<Value>,
    report = input.report) {
    const key = operation + ':' + id;
    retries.delete(key);
    const receipt = send(owners, operation, request, undefined, report);
    void receipt?.then((outcome) => {
      if (operation === 'withdraw' && outcome.kind === 'answered' && outcome.value === true) {
        for (const work of pending) work.withdrawn(id);
      }
      if (!exited && (outcome.kind === 'refused' || (outcome.kind === 'answered' && outcome.value === false))) {
        retries.set(key, (retryOwners, retryReport) => { stop(retryOwners, operation, id, request, retryReport); });
      }
    });
    return receipt;
  }

  return Object.freeze({
    offers: (name: ClaudeCodeControlName | 'cancelAsyncMessage'): boolean => typeof input.control()?.[name] === 'function',
    send, stop,
    /** `attached`: the input's waiter observes its consumption as it arrives (a turn reader its prompt; ownClaudeCodeReceipt). */
    input(owners: ClaudeCodeWriteOwners, operation: string, push: () => void, consumed: (message: NativeRecord) => boolean, withdrawalId?: string,
      attached = false) {
      return track<void>(owners, operation, () => { push(); }, (message) => consumed(message) ? { value: undefined } : undefined, undefined,
        withdrawalId ? { id: withdrawalId, value: undefined } : undefined, input.report, attached);
    },
    observe(message: NativeRecord) {
      if (message.parent_tool_use_id || message.agent_id) return;
      if (message.type === 'system' && message.subtype === 'init' && typeof message.uuid === 'string') {
        if (initIds.has(message.uuid)) return;
        initIds.add(message.uuid);
      }
      for (const work of pending) work.frame(message);
    },
    /** Close's retries of refused stops and withdrawals, owned by `owners` and reported through `report`. */
    retry(owners: ClaudeCodeWriteOwners, report?: ClaudeCodeSenderInput['report']) { for (const again of [...retries.values()]) again(owners, report); },
    owed: () => pending.size > 0 || retries.size > 0,
    drained: () => Promise.all([...pending].map((work) => work.settled)),
  });
}

// Only live operations can be joined. Register retirement before exposing the promise to a caller.
export function createClaudeCodeInFlight<Key, Operation>() {
  const calls = new Map<Key, Operation>();
  return {
    get: (key: Key) => calls.get(key),
    start(key: Key, operation: Operation, settled: Promise<unknown>): Operation {
      calls.set(key, operation);
      const retire = () => { if (calls.get(key) === operation) calls.delete(key); };
      void settled.then(retire, retire);
      return operation;
    },
  };
}
