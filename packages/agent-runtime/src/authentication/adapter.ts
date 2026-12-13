// ------------------------------------------------------------------------------------------------
//                adapter.ts - Authentication port validation and attempt tracking - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentIsoDateTime,
  type AgentAuthenticationFlow,
  type AgentCapabilities,
} from "@agen-ai/agent-protocol";

import { throwAgentProviderContractError } from "../contractErrors.js";
import { parseAgentProviderTechnicalId, throwIfAgentOperationAborted } from "../foundation.js";
import { SESSION_STOPPED, untilStopped } from "../internal/untilStopped.js";
import type { AgentAuthenticationProgress, AgentProviderOutput } from "../outputs.js";
import {
  validateAgentProviderOperationResult,
  validateAgentProviderOutputForContext,
} from "../outputValidation.js";
import type {
  AgentProviderAuthentication,
  AgentProviderAuthenticationCancelInput,
  AgentProviderAuthenticationRespondInput,
  AgentProviderAuthenticationSignOutInput,
  AgentProviderAuthenticationStartInput,
  AgentProviderOperationResult,
} from "../sessions.js";
import { parseAgentProviderAuthenticationMethods, type AgentProviderAuthenticationListMethodsInput } from "./methods.js";
import type { AgentAuthenticationInteraction } from "./types.js";
import { parseAgentAuthenticationInput } from "./validation.js";

// ------------------------------------------------------------------------------------------------
//                Output Rules
// ------------------------------------------------------------------------------------------------

const CANCEL_REASONS = ["user_requested", "timeout", "shutdown", "other"] as const;
const READER_CHANNEL = "agen-ai:agent-runtime:authentication-reader";

/** Reports, without content, an attempt's terminal progress the runtime pulled for a reader the application had released. */
function reportUnreadTerminal(providerKey: AgentCapabilities["providerKey"], attemptId: string, status: string): void {
  // Keep the runtime entrypoints independent of Node's built-ins.
  void import("node:diagnostics_channel").then(
    (diagnostics) => {
      diagnostics.channel(READER_CHANNEL).publish({ code: "authentication_terminal_unread", providerKey, attemptId, status });
    },
    () => {},
  );
}

interface ActiveAttempt {
  readonly flow: AgentAuthenticationFlow;
  interaction?: AgentAuthenticationInteraction;
  /** A terminal outcome arrived, from the iterator or a receipt: input stays closed while the iterator drains. */
  ended?: boolean;
  /** The highest terminal output offset any of its progress carried, kept across progress with another interaction or none. */
  offset?: number;
}

/**
 * One freshness rule for an attempt's progress, from its login iterator or a receipt: a terminal outcome is final, and a
 * terminal prompt older than the latest one, by its output offset, changes nothing.
 */
function observeProgress(attempt: ActiveAttempt, progress: AgentAuthenticationProgress): void {
  if (attempt.ended === true) return;
  if (progress.status !== "awaiting_user") {
    attempt.ended = true;
    attempt.interaction = undefined;
    return;
  }
  const next = progress.interaction;
  if (next?.kind === "terminal") {
    if (attempt.offset !== undefined && next.outputOffset < attempt.offset) return;
    attempt.offset = next.outputOffset;
  }
  attempt.interaction = next;
}

function assertAuthenticationOutputKind(
  providerKey: AgentCapabilities["providerKey"],
  output: AgentProviderOutput,
  allowProgress = true,
): void {
  if ((allowProgress && output.kind === "authentication") || output.kind === "lifecycle" || output.kind === "evidence") {
    return;
  }
  throwAgentProviderContractError(
    providerKey,
    "output_capability_mismatch",
    "Authentication may emit only authentication, lifecycle, or evidence output.",
  );
}

function validatedResult(
  capabilities: AgentCapabilities,
  result: AgentProviderOperationResult,
  attempt?: Readonly<{ attemptId: string; flow?: AgentAuthenticationFlow }>,
): AgentProviderOperationResult {
  const validated = validateAgentProviderOperationResult(result, {
    capabilities,
    providerKey: capabilities.providerKey,
    ...(attempt === undefined ? {} : { authenticationAttemptId: attempt.attemptId }),
    ...(attempt?.flow === undefined ? {} : { authenticationFlow: attempt.flow }),
  });
  for (const output of validated.outputs ?? []) {
    assertAuthenticationOutputKind(capabilities.providerKey, output, attempt !== undefined);
  }
  return validated;
}

// ------------------------------------------------------------------------------------------------
//                Port Validation
// ------------------------------------------------------------------------------------------------

/** Input reaches only an attempt the adapter is still yielding whose latest interaction accepts it. */
export function validateAgentProviderAuthentication(
  capabilities: AgentCapabilities,
  declared: AgentProviderAuthentication,
): AgentProviderAuthentication {
  if (declared.kind === "unsupported") return Object.freeze({ kind: "unsupported" as const });
  const providerKey = capabilities.providerKey;
  const flows = capabilities.authentication.kind === "supported" ? capabilities.authentication.flows : [];
  const attempts = new Map<string, ActiveAttempt>();
  const { respond, signOut, listMethods } = declared;
  /** A receipt's validated progress counts like the iterator's, under the same freshness rule, while that attempt runs. */
  const observeReceipt = (attemptId: string, attempt: ActiveAttempt | undefined, result: AgentProviderOperationResult) => {
    if (attempt === undefined || attempts.get(attemptId) !== attempt) return result;
    for (const output of result.outputs ?? []) if (output.kind === "authentication") observeProgress(attempt, output.progress);
    return result;
  };

  const start = (input: AgentProviderAuthenticationStartInput): AsyncIterable<AgentProviderOutput> => {
    try {
      throwIfAgentOperationAborted(input.signal);
      const attemptId = parseAgentProviderTechnicalId(input.attemptId, "authentication attemptId");
      if (!flows.includes(input.flow)) {
        throwAgentProviderContractError(providerKey, "input_capability_mismatch",
          "Agent authentication flow is not declared by provider capabilities.");
      }
      if (attempts.has(attemptId)) {
        throwAgentProviderContractError(providerKey, "input_operation_mismatch",
          "Agent authentication attempt is already running.");
      }
      const deadlineAt = input.deadlineAt === undefined ? undefined : parseAgentIsoDateTime(input.deadlineAt);
      const methodId = input.methodId === undefined ? undefined : parseAgentProviderTechnicalId(input.methodId, "authentication methodId");
      const attempt: ActiveAttempt = { flow: input.flow };

      const source = declared.start({
        attemptId,
        flow: input.flow,
        ...(methodId === undefined ? {} : { methodId }),
        ...(deadlineAt === undefined ? {} : { deadlineAt }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })[Symbol.asyncIterator]();
      const done = { done: true, value: undefined } as const;
      const readerLifetime = new AbortController();
      let closed = false;
      type Read = IteratorResult<AgentProviderOutput, undefined>;
      let reading: Promise<Read> | undefined;
      const close = () => {
        closed = true;
        if (attempts.get(attemptId) === attempt) attempts.delete(attemptId);
        readerLifetime.abort();
      };
      const returnSource = () => {
        void Promise.resolve().then(() => source.return?.()).catch(() => {});
      };
      const releaseReader = () => {
        if (closed) return;
        close();
        returnSource();
      };
      // A provider counts a read it resolved as delivered, so a terminal it hands to a read the release overtook reached
      // no application and is reported here, once.
      const reportUnread = (pulled: Promise<IteratorResult<AgentProviderOutput>>) => {
        void pulled.then((candidate) => {
          if (candidate.done) return;
          let output: AgentProviderOutput;
          try {
            output = validateAgentProviderOutputForContext(candidate.value, {
              capabilities, providerKey, authenticationAttemptId: attemptId, authenticationFlow: input.flow,
            });
          } catch {
            return;
          }
          if (output.kind === "authentication" && output.progress.status !== "awaiting_user") {
            reportUnreadTerminal(providerKey, attemptId, output.progress.status);
          }
        }, () => {});
      };
      const next = async (): Promise<Read> => {
        if (closed) return done;
        // The provider owns the unread iterable. This table validates only active, interactive readers.
        const current = attempts.get(attemptId);
        if (current && current !== attempt) {
          releaseReader();
          throwAgentProviderContractError(providerKey, "input_operation_mismatch",
            "Agent authentication attempt is already running.");
        }
        attempts.set(attemptId, attempt);
        const pulled = Promise.resolve(source.next());
        const candidate = await untilStopped(pulled, readerLifetime.signal);
        if (candidate === SESSION_STOPPED || closed) {
          reportUnread(pulled);
          throwIfAgentOperationAborted(input.signal);
          return done;
        }
        if (candidate.done) {
          close();
          return done;
        }
        const output = validateAgentProviderOutputForContext(candidate.value, {
          capabilities, providerKey, authenticationAttemptId: attemptId, authenticationFlow: input.flow,
        });
        assertAuthenticationOutputKind(providerKey, output);
        if (output.kind === "authentication") observeProgress(attempt, output.progress);
        return { done: false, value: output };
      };
      const iterator: AsyncIterator<AgentProviderOutput> = {
        next() {
          const read = (reading ? reading.then(next, next) : next()).catch((error: unknown) => {
            releaseReader();
            throw error;
          });
          reading = read;
          const clear = () => { if (reading === read) reading = undefined; };
          void read.then(clear, clear);
          return read;
        },
        async return() {
          releaseReader();
          return done;
        },
        async throw(cause: unknown) {
          releaseReader();
          throw cause;
        },
      };
      return { [Symbol.asyncIterator]: () => iterator };
    } catch (error) {
      return (async function* () { throw error; })();
    }
  };

  const cancel = async (input: AgentProviderAuthenticationCancelInput) => {
    throwIfAgentOperationAborted(input.signal);
    const attemptId = parseAgentProviderTechnicalId(input.attemptId, "authentication attemptId");
    const providerLoginId = input.providerLoginId === undefined
      ? undefined
      : parseAgentProviderTechnicalId(input.providerLoginId, "providerLoginId");
    if (input.reason !== undefined && !CANCEL_REASONS.includes(input.reason)) {
      throw new TypeError("Agent authentication cancel reason is unsupported.");
    }
    const attempt = attempts.get(attemptId);
    const flow = attempt?.flow;
    return observeReceipt(attemptId, attempt, validatedResult(capabilities, await declared.cancel({
      attemptId,
      ...(providerLoginId === undefined ? {} : { providerLoginId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }), { attemptId, ...(flow === undefined ? {} : { flow }) }));
  };

  return Object.freeze({
    kind: "supported" as const,
    start,
    cancel,
    ...(respond === undefined ? {} : {
      respond: async (input: AgentProviderAuthenticationRespondInput) => {
        throwIfAgentOperationAborted(input.signal);
        const attemptId = parseAgentProviderTechnicalId(input.attemptId, "authentication attemptId");
        const attempt = attempts.get(attemptId);
        if (attempt === undefined) {
          return throwAgentProviderContractError(providerKey, "input_operation_mismatch",
            "Agent authentication input targets no running attempt.");
        }
        if (attempt.interaction?.kind !== "terminal" || !attempt.interaction.acceptsInput) {
          return throwAgentProviderContractError(providerKey, "input_operation_mismatch",
            "Agent authentication attempt is not waiting for terminal input.");
        }
        let data: ReturnType<typeof parseAgentAuthenticationInput>;
        try {
          data = parseAgentAuthenticationInput(input.input);
        } catch {
          return throwAgentProviderContractError(providerKey, "input_operation_mismatch",
            "Agent authentication input must be terminal data of at most 4,096 characters.");
        }
        input.onProviderExecutionStarted?.();
        return observeReceipt(attemptId, attempt, validatedResult(capabilities, await respond.call(declared, {
          attemptId,
          input: data,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }), { attemptId, flow: attempt.flow }));
      },
    }),
    ...(listMethods === undefined ? {} : {
      listMethods: async (input: AgentProviderAuthenticationListMethodsInput = {}) => {
        throwIfAgentOperationAborted(input.signal);
        const methods = await listMethods.call(declared, input.signal === undefined ? {} : { signal: input.signal });
        try {
          return parseAgentProviderAuthenticationMethods(methods, flows);
        } catch {
          return throwAgentProviderContractError(providerKey, "output_capability_mismatch",
            "Agent authentication methods must be unique, canonical and use declared flows.");
        }
      },
    }),
    ...(signOut === undefined ? {} : {
      signOut: async (input: AgentProviderAuthenticationSignOutInput = {}) => {
        throwIfAgentOperationAborted(input.signal);
        return validatedResult(capabilities, await signOut.call(declared,
          input.signal === undefined ? {} : { signal: input.signal }));
      },
    }),
  });
}
