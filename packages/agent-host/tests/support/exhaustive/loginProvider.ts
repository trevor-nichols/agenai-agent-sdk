// ------------------------------------------------------------------------------------------------
//                loginProvider.ts - A contract-keeping login harness whose every native step waits on a latch
// ------------------------------------------------------------------------------------------------

import type { AgentError } from "@agen-ai/agent-protocol";
import {
  createAgentAuthenticationOutput,
  createAgentAuthenticationState,
  createAgentProviderReadiness,
  type AgentProviderAuthentication,
  type AgentProviderOperationResult,
  type MaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";

import type { Latches } from "./latches.js";
import { reached } from "./reach.js";

const REFUSED: AgentError = Object.freeze({ category: "authentication", code: "scripted_refused", message: "Refused.", recovery: Object.freeze({ kind: "retry" }) });
const EPOCH = Date.UTC(2026, 0, 1);
/** An account read's `checkedAt` encodes the logical time the read was entered, so a stale publication is visible. */
export const enteredAt = (checkedAt: string) => (Date.parse(checkedAt) - EPOCH) / 1_000;

/**
 * Every value each native login operation can return, as the runtime validates it. `completed+respond` yields the
 * reader's `completed` output and enters typed input in the moment the runtime validates it, before the host reads it;
 * `completed+progress` is a `completed` receipt that carries the sign-in's own `completed` progress, and `failed+progress` a
 * refused one that carries it. `disable` is a newer prompt from the reader that accepts no input, `completed+prompt` a
 * `completed` input receipt that carries a newer prompt accepting input, and `completed+stale` one whose accepting prompt
 * the harness wrote as it took the input, so a prompt the reader published meanwhile is newer. Every prompt has the
 * terminal output offset at which the harness wrote it. `command` and `bare` are progress awaiting the user with a login
 * command to run, and with no interaction: neither accepts typed input or carries an offset.
 */
export const LOGIN_VALUES = {
  reader: ["completed", "completed+respond", "failed", "canceled", "expired", "end", "throw", "disable", "command", "bare"],
  cleanup: ["success", "throw"],
  input: ["completed", "completed+progress", "completed+prompt", "completed+stale", "accepted", "waiting_for_request", "failed", "canceled", "throw"],
  cancel: ["canceled", "completed", "completed+progress", "failed+progress", "accepted", "waiting_for_request", "failed", "throw"],
  sign_out: ["completed", "accepted", "waiting_for_request", "failed", "canceled"],
  read: ["ok", "fail"],
  catalog: ["ok", "throw"],
} as const satisfies Readonly<Record<string, readonly string[]>>;
export type LoginLatch = keyof typeof LOGIN_VALUES;

/** What the harness itself did for one attempt, as the native side confirmed it. */
export interface NativeAttempt {
  readonly id: string;
  reader: "live" | "ended";
  /** The reader ended, by returning or throwing, before any cancel of the attempt was dispatched. */
  endedBeforeCancel: boolean;
  /**
   * The harness gave the host no proof the attempt ended: its reader threw, or an input or cancel receipt was uncertain or
   * refused. Only a later definitive cancel proves it.
   */
  unproven: boolean;
  /** The attempt's first terminal outcome, from its reader or from a receipt's progress; the harness reports no other. */
  terminal?: string;
  /** The harness's latest prompt for the attempt, from its reader or a receipt, accepts typed input. */
  accepting: boolean;
  /** The terminal output offset of the harness's freshest prompt, and the next offset it writes at. */
  promptAt: number;
  written: number;
  /** The reader threw before any terminal outcome: the harness proved nothing about how the sign-in ended. */
  threw?: boolean;
  terminalAt?: number;
  /** The harness completed the sign-in: its reader or a receipt reported `completed` progress. */
  signedIn: boolean;
  /** When a `canceled` or `completed` cancel receipt was returned, and which. */
  canceledAt?: number;
  canceledBy?: "canceled" | "completed";
  /** Cancels dispatched, and those still without a receipt. */
  cancels: number;
  cancelsInFlight: number;
  /** The login deadline passed while the attempt was running. */
  expired: boolean;
  /** Typed input the harness holds: sent, without a `completed`, `failed` or `canceled` receipt or a definitive cancel since. */
  inputLive: boolean;
  inputsInFlight: number;
  /** Each typed input the harness took, by its data, and its receipt once returned. */
  readonly inputs: { readonly data: string; value?: string; at?: number }[];
}

/** The account as the harness holds it, and every transition it confirmed, by logical time. */
export interface NativeLogin {
  account: "authenticated" | "unauthenticated";
  readonly transitions: number[];
  readonly attempts: Map<string, NativeAttempt>;
  signingOut: boolean;
  signOutsInFlight: number;
  /** Every native sign-out dispatched, a confirmation included. */
  signOutDispatches: number;
}

export interface LoginHooks {
  /** Each native call in the moment the harness receives it, before the harness's record changes. */
  readonly dispatched: (kind: "start" | "input" | "cancel" | "sign_out", attemptId?: string) => void;
  /** The runtime is validating the reader's `completed` output for `completed+respond`. */
  readonly validating: () => void;
  readonly values: (kind: LoginLatch) => readonly string[];
}

const prompt = (attemptId: string, acceptsInput: boolean, outputOffset: number) => createAgentAuthenticationOutput({ attemptId,
  occurredAt: new Date().toISOString(), status: "awaiting_user",
  interaction: { kind: "terminal", output: acceptsInput ? "Enter the code: " : "Checking: ", outputOffset, acceptsInput } });
const completedProgress = (attemptId: string) => createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "completed" });
const receipt = (value: string, attemptId: string, promptAt = 0): AgentProviderOperationResult => {
  if (value === "failed") return { status: value, error: REFUSED };
  if (value === "failed+progress") return { status: "failed", error: REFUSED, outputs: [completedProgress(attemptId)] };
  if (value === "throw") throw new Error("The scripted call failed after dispatch.");
  if (value === "completed+progress") return { status: "completed", outputs: [completedProgress(attemptId)] };
  if (value === "completed+prompt" || value === "completed+stale") return { status: "completed", outputs: [prompt(attemptId, true, promptAt)] };
  return { status: value as AgentProviderOperationResult["status"] };
};

export function scriptedLogin(latches: Latches, account: NativeLogin["account"], hooks: LoginHooks) {
  const native: NativeLogin = { account, transitions: [], attempts: new Map(), signingOut: false, signOutsInFlight: 0, signOutDispatches: 0 };
  const confirm = (next: NativeLogin["account"]) => {
    native.account = next;
    native.transitions.push(latches.now());
  };
  const hold = (kind: LoginLatch, signal?: AbortSignal) => latches.hold(kind, hooks.values(kind), signal);
  /**
   * The attempt's outcome, kept consistent as a real harness would: after a `canceled` receipt it reports only `canceled`,
   * and once an outcome exists neither the reader nor a receipt reports a different one.
   */
  const decide = (attempt: NativeAttempt, chosen: string) => {
    const status = attempt.terminal ?? (attempt.canceledBy === "canceled" ? "canceled" : chosen);
    if (attempt.terminal === undefined) attempt.terminalAt = latches.now();
    attempt.terminal = status;
    if (status === "completed" && !attempt.signedIn) {
      attempt.signedIn = true;
      confirm("authenticated");
    }
    return status;
  };
  const attemptOf = (attemptId: string) => native.attempts.get(attemptId)!;
  const ended = (attempt: NativeAttempt) => {
    attempt.reader = "ended";
    attempt.endedBeforeCancel = attempt.cancels === 0;
  };
  const login: Extract<AgentProviderAuthentication, { kind: "supported" }> = {
    kind: "supported",
    async *start({ attemptId, signal }) {
      hooks.dispatched("start", attemptId);
      reached("AgentProviderAuthentication.start");
      const attempt: NativeAttempt = { id: attemptId, reader: "live", endedBeforeCancel: false, unproven: false, signedIn: false, cancels: 0,
        cancelsInFlight: 0, expired: false, inputLive: false, inputsInFlight: 0, inputs: [], accepting: true, promptAt: 0, written: 1 };
      native.attempts.set(attemptId, attempt);
      try {
        yield prompt(attemptId, true, 0);
        let outcome = await hold("reader", signal);
        while (outcome === "disable" || outcome === "command" || outcome === "bare") {
          attempt.accepting = false;
          if (outcome === "disable") {
            attempt.promptAt = attempt.written++;
            yield prompt(attemptId, false, attempt.promptAt);
          } else {
            yield createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
              ...(outcome === "command" ? { interaction: { kind: "command", command: "/usr/local/bin/harness", args: ["login"] } } : {}) });
          }
          outcome = await hold("reader", signal);
        }
        if (outcome === "throw") {
          attempt.threw = true;
          throw new Error("The scripted login failed.");
        }
        if (outcome === "end") return;
        const status = decide(attempt, outcome === "completed+respond" ? "completed" : outcome);
        attempt.accepting = false;
        const output = createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: status as "completed",
          ...(status === "failed" ? { error: REFUSED } : {}) });
        let validated = outcome !== "completed+respond";
        yield validated ? output : new Proxy(output, { get(target, key, receiver) {
          if (!validated && key !== "then") {
            validated = true;
            hooks.validating();
          }
          return Reflect.get(target, key, receiver);
        } });
        if (await hold("cleanup", signal) === "throw") throw new Error("The scripted login cleanup failed.");
      } catch (error) {
        attempt.unproven = true;
        throw error;
      } finally {
        ended(attempt);
      }
    },
    /** Typed input the harness may hold until a definitive cancel; `accepted` or a throw leaves it live until one. */
    async respond({ attemptId, input }) {
      hooks.dispatched("input", attemptId);
      reached("AgentProviderAuthentication.respond");
      const attempt = attemptOf(attemptId);
      const taken: NativeAttempt["inputs"][number] = { data: input.data };
      attempt.inputs.push(taken);
      attempt.inputLive = true;
      attempt.inputsInFlight += 1;
      const takenAt = attempt.written++;
      const value = await hold("input");
      attempt.inputsInFlight -= 1;
      const progress = value === "completed+progress" && decide(attempt, "completed") === "completed";
      Object.assign(taken, { value: progress || value !== "completed+progress" ? value : "completed", at: latches.now() });
      const promptAt = value === "completed+prompt" ? attempt.written++ : takenAt;
      if ((value === "completed+prompt" || value === "completed+stale") && attempt.terminal === undefined && promptAt >= attempt.promptAt) {
        attempt.accepting = true;
        attempt.promptAt = promptAt;
      }
      if (["completed", "completed+progress", "completed+prompt", "completed+stale", "failed", "canceled"].includes(value)) attempt.inputLive = false;
      else attempt.unproven = true;
      return receipt(taken.value!, attemptId, promptAt);
    },
    /** `canceled` or `completed` ends the native login and every input it holds. */
    async cancel({ attemptId }) {
      hooks.dispatched("cancel", attemptId);
      reached("AgentProviderAuthentication.cancel");
      const attempt = attemptOf(attemptId);
      attempt.cancels += 1;
      attempt.cancelsInFlight += 1;
      const value = await hold("cancel");
      attempt.cancelsInFlight -= 1;
      const progress = (value === "completed+progress" || value === "failed+progress") && decide(attempt, "completed") === "completed";
      if (value === "canceled" || value.startsWith("completed")) {
        attempt.canceledAt ??= latches.now();
        attempt.canceledBy ??= value === "canceled" ? "canceled" : "completed";
        attempt.inputLive = false;
      } else attempt.unproven = true;
      const shown = value === "failed+progress" ? (progress ? value : "failed") : progress || value !== "completed+progress" ? value : "completed";
      return receipt(shown, attemptId);
    },
    async signOut() {
      hooks.dispatched("sign_out");
      reached("AgentProviderAuthentication.signOut");
      native.signOutsInFlight += 1;
      native.signOutDispatches += 1;
      const value = await hold("sign_out");
      native.signOutsInFlight -= 1;
      if (value === "completed") {
        native.signingOut = false;
        confirm("unauthenticated");
      } else if (value === "accepted" || value === "waiting_for_request") native.signingOut = true;
      return receipt(value, "");
    },
  };
  /** A read reports the account as it stood when the read was entered. */
  const entered = async (signal: AbortSignal | undefined) => {
    const at = latches.now();
    const status = native.account;
    if (await hold("read", signal) === "fail") throw new Error("The scripted read failed.");
    return { status, checkedAt: new Date(EPOCH + at * 1_000).toISOString() };
  };
  const read = async (input?: Readonly<{ signal?: AbortSignal }>) => {
    reached("AgentInstanceAuthenticationStatePort.read");
    const { status, checkedAt } = await entered(input?.signal);
    return createAgentAuthenticationState(status === "authenticated"
      ? { status, checkedAt, method: "harness_login", accountLabel: "scripted@example.com" } : { status, checkedAt });
  };
  /**
   * The instance with this login, its account read through `authenticationState`, or through readiness as an instance
   * without that port; `catalog` holds its configuration reads too.
   */
  const install = (instance: MaterializedAgentProviderInstance, options: Readonly<{ readiness?: boolean; catalog?: boolean }> = {})
    : MaterializedAgentProviderInstance => {
    const { configuration } = instance;
    const { authenticationState: _state, ...rest } = instance;
    return { ...rest, adapter: { ...instance.adapter, authentication: login },
      ...(options.readiness === true ? { checkReadiness: async (input?: Readonly<{ signal?: AbortSignal }>) => {
        reached("MaterializedAgentProviderInstance.checkReadiness");
        const { status, checkedAt } = await entered(input?.signal);
        return createAgentProviderReadiness({ status: status === "authenticated" ? "ready" : "missing_credentials", checkedAt, version: "1.0.0" });
      } } : { authenticationState: { read } }),
      ...(configuration === undefined || options.catalog !== true ? {} : { configuration: { ...configuration, async listConfiguration(input = {}) {
        reached("AgentInstanceConfigurationPort.listConfiguration");
        if (await hold("catalog", input.signal) === "throw") throw new Error("The scripted catalog read failed.");
        return configuration.listConfiguration(input);
      } } }) };
  };
  return { native, login, read, install };
}
