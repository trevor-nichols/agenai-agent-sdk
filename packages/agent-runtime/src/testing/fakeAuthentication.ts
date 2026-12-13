// ------------------------------------------------------------------------------------------------
//                fakeAuthentication.ts - Deterministic fake harness login and sign-in state - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow, AgentError } from "@agen-ai/agent-protocol";

import type { AgentInstanceAuthenticationStatePort } from "../authentication/types.js";
import { createAgentAuthenticationState } from "../authentication/validation.js";
import { throwIfAgentOperationAborted } from "../foundation.js";
import { createAgentAuthenticationOutput, type AgentProviderOutput } from "../outputs.js";
import type {
  AgentProviderAuthentication,
  AgentProviderAuthenticationCancelInput,
  AgentProviderAuthenticationStartInput,
} from "../sessions.js";

// ------------------------------------------------------------------------------------------------
//                Fixture Contracts
// ------------------------------------------------------------------------------------------------

export interface FakeAgentAuthenticationOptions {
  /** Login flows the fake harness offers; the fake's capabilities declare exactly these. */
  readonly flows: readonly AgentAuthenticationFlow[];
  /** Without an `apiKey` in the driver configuration or a login, readiness and session opening refuse. */
  readonly requireCredentials?: boolean;
}

export interface FakeAgentAuthenticationControl {
  /** Stands in for the user approving a device-code or browser login in their own browser. */
  readonly approve: (userCode: string) => void;
}

export interface FakeAgentAuthenticationSnapshot {
  readonly attempts: readonly Readonly<{ attemptId: string; flow: AgentAuthenticationFlow }>[];
  readonly cancels: readonly Readonly<{ attemptId: string; reason?: AgentProviderAuthenticationCancelInput["reason"] }>[];
  readonly responses: readonly Readonly<{ attemptId: string; data: string }>[];
  readonly signOutCount: number;
}

export const FAKE_AGENT_ACCOUNT_LABEL = "fake-user@example.com";
export const FAKE_AGENT_DEVICE_VERIFICATION_URL = "https://fake.example/device";

const AUTHENTICATION_REQUIRED: AgentError = Object.freeze({
  category: "authentication",
  code: "fake_authentication_required",
  message: "The fake harness is not signed in.",
  recovery: Object.freeze({ kind: "user_action", action: "authenticate" }),
});

const CODE_REJECTED: AgentError = Object.freeze({
  category: "authentication",
  code: "fake_authentication_code_rejected",
  message: "The fake harness rejected the login code.",
  recovery: Object.freeze({ kind: "retry" }),
});

export class FakeAgentAuthenticationError extends Error {
  readonly agentError = AUTHENTICATION_REQUIRED;

  constructor() {
    super(AUTHENTICATION_REQUIRED.message);
    this.name = "FakeAgentAuthenticationError";
  }
}

type AttemptOutcome = "approved" | "canceled" | "rejected" | "aborted";

interface WaitingAttempt {
  readonly flow: AgentAuthenticationFlow;
  readonly code: string;
  readonly settle: (outcome: AttemptOutcome) => void;
}

interface MutableAuthenticationRecord {
  readonly attempts: { attemptId: string; flow: AgentAuthenticationFlow }[];
  readonly cancels: { attemptId: string; reason?: AgentProviderAuthenticationCancelInput["reason"] }[];
  readonly responses: { attemptId: string; data: string }[];
  signOutCount: number;
  codeSequence: number;
}

export interface FakeAuthenticationHub {
  readonly control: FakeAgentAuthenticationControl;
  readonly snapshot: () => FakeAgentAuthenticationSnapshot;
  readonly instance: (input: Readonly<{
    options: FakeAgentAuthenticationOptions;
    apiKey: string | undefined;
    now: () => string;
  }>) => FakeInstanceAuthentication;
}

export interface FakeInstanceAuthentication {
  readonly adapter: AgentProviderAuthentication;
  readonly state: AgentInstanceAuthenticationStatePort;
  readonly signedIn: () => boolean;
  readonly assertSignedIn: () => void;
}

// ------------------------------------------------------------------------------------------------
//                Fake Harness Login
// ------------------------------------------------------------------------------------------------

function interactionFor(flow: AgentAuthenticationFlow, code: string) {
  if (flow === "device_code") {
    return {
      verificationUrl: FAKE_AGENT_DEVICE_VERIFICATION_URL,
      userCode: code,
      interaction: { kind: "device_code" as const, verificationUrl: FAKE_AGENT_DEVICE_VERIFICATION_URL, userCode: code },
    };
  }
  if (flow === "browser") {
    const url = `https://fake.example/login?code=${code}`;
    return { verificationUrl: url, interaction: { kind: "browser" as const, url } };
  }
  return {
    interaction: {
      kind: "terminal" as const,
      output: `Fake harness login.\nType the code ${code} to sign in: `,
      outputOffset: 0,
      acceptsInput: true,
    },
  };
}

export function createFakeAuthenticationHub(): FakeAuthenticationHub {
  const record: MutableAuthenticationRecord = { attempts: [], cancels: [], responses: [], signOutCount: 0, codeSequence: 0 };
  const instances = new Set<ReadonlyMap<string, WaitingAttempt>>();

  const instance: FakeAuthenticationHub["instance"] = ({ options, apiKey, now }) => {
    const waiting = new Map<string, WaitingAttempt>();
    instances.add(waiting);
    let login: Readonly<{ accountLabel: string }> | null = null;
    const signedIn = () => login !== null || apiKey !== undefined;

    const start = async function* (input: AgentProviderAuthenticationStartInput): AsyncIterable<AgentProviderOutput> {
      throwIfAgentOperationAborted(input.signal);
      record.attempts.push({ attemptId: input.attemptId, flow: input.flow });
      record.codeSequence += 1;
      const code = `FAKE-${String(record.codeSequence).padStart(4, "0")}`;
      let settle!: (outcome: AttemptOutcome) => void;
      const outcome = new Promise<AttemptOutcome>((resolve) => { settle = resolve; });
      waiting.set(input.attemptId, { flow: input.flow, code, settle });
      const aborted = () => settle("aborted");
      input.signal?.addEventListener("abort", aborted, { once: true });
      const progress = (
        status: "awaiting_user" | "completed" | "failed" | "canceled",
        extra: Omit<Parameters<typeof createAgentAuthenticationOutput>[0], "attemptId" | "status" | "occurredAt"> = {},
      ) =>
        createAgentAuthenticationOutput({ attemptId: input.attemptId, status, occurredAt: now(), ...extra });
      try {
        yield progress("awaiting_user", {
          ...interactionFor(input.flow, code),
          ...(input.deadlineAt === undefined ? {} : { expiresAt: input.deadlineAt }),
        });
        const result = await outcome;
        throwIfAgentOperationAborted(input.signal);
        if (result === "approved") {
          login = { accountLabel: FAKE_AGENT_ACCOUNT_LABEL };
          yield progress("completed", { accountLabel: FAKE_AGENT_ACCOUNT_LABEL });
        } else if (result === "rejected") {
          yield progress("failed", { error: CODE_REJECTED });
        } else if (result === "canceled") {
          yield progress("canceled");
        }
      } finally {
        input.signal?.removeEventListener("abort", aborted);
        waiting.delete(input.attemptId);
      }
    };

    const adapter: AgentProviderAuthentication = options.flows.length === 0
      ? { kind: "unsupported" }
      : {
          kind: "supported",
          start,
          cancel: async (input) => {
            record.cancels.push({ attemptId: input.attemptId, ...(input.reason === undefined ? {} : { reason: input.reason }) });
            waiting.get(input.attemptId)?.settle("canceled");
            return { status: "canceled" };
          },
          respond: async (input) => {
            record.responses.push({ attemptId: input.attemptId, data: input.input.data });
            const attempt = waiting.get(input.attemptId);
            if (attempt?.flow !== "terminal") return { status: "failed", error: CODE_REJECTED };
            attempt.settle(input.input.data.trim() === attempt.code ? "approved" : "rejected");
            return { status: "completed" };
          },
          signOut: async () => {
            record.signOutCount += 1;
            login = null;
            return { status: "completed" };
          },
        };

    return Object.freeze({
      adapter,
      state: Object.freeze({
        read: async (input?: Readonly<{ signal?: AbortSignal }>) => {
          throwIfAgentOperationAborted(input?.signal);
          if (login !== null) {
            return createAgentAuthenticationState({ status: "authenticated", checkedAt: now(), method: "harness_login", accountLabel: login.accountLabel });
          }
          if (apiKey !== undefined) return createAgentAuthenticationState({ status: "authenticated", checkedAt: now(), method: "api_key" });
          return createAgentAuthenticationState({ status: options.requireCredentials ? "unauthenticated" : "unknown", checkedAt: now() });
        },
      }),
      signedIn,
      assertSignedIn: () => {
        if (options.requireCredentials && !signedIn()) throw new FakeAgentAuthenticationError();
      },
    });
  };

  return Object.freeze({
    control: Object.freeze({
      approve: (userCode: string) => {
        const attempt = [...instances].flatMap((waiting) => [...waiting.values()]).find((candidate) => candidate.code === userCode && candidate.flow !== "terminal");
        if (attempt === undefined) throw new TypeError("No fake device-code or browser login is waiting for that code.");
        attempt.settle("approved");
      },
    }),
    snapshot: () => Object.freeze({
      attempts: Object.freeze(record.attempts.map((attempt) => Object.freeze({ ...attempt }))),
      cancels: Object.freeze(record.cancels.map((cancel) => Object.freeze({ ...cancel }))),
      responses: Object.freeze(record.responses.map((response) => Object.freeze({ ...response }))),
      signOutCount: record.signOutCount,
    }),
    instance,
  });
}
