// ------------------------------------------------------------------------------------------------
//                matrixProvider.ts - The runtime fake with one native operation under a scripted outcome
// ------------------------------------------------------------------------------------------------

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";
import {
  createAgentProviderSessionCleanupError,
  type AgentProviderAuthentication,
  type AgentProviderDriver,
  type AgentProviderOutput,
  type AgentProviderSession,
  type AgentProviderTurnInterruptionResult,
} from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostError } from "../../src/index.js";
import { matrixAuthentication } from "./matrixLogin.js";

export const MATRIX_CANARY = "sk-matrix-canary-41d7";

/**
 * How the target's native or store call ends: definitively, refused before any effect, `accepted`, a throw after dispatch,
 * never until its teardown, or a throw of a value whose inspection itself throws (`hostile`: a Proxy every trap of which
 * throws; `nested`: a host error whose nested metadata getters throw).
 */
export type Cell = "settled" | "refused" | "accepted" | "thrown" | "pending" | "hostile" | "nested";
export type Target = "open" | "resume" | "branch" | "turn" | "steer" | "interrupt" | "answer" | "deadline" | "close" | "close_retry"
  | "login" | "respond" | "cancel" | "sign_out" | "sign_out_confirm" | "catalog" | "account" | "materialize" | "release"
  | "load" | "record" | "save" | "delete";

const failure = (code: string) => ({ category: "provider", code, message: MATRIX_CANARY, recovery: { kind: "retry" } }) as const;
const thrown = () => Object.assign(new Error(MATRIX_CANARY, { cause: new Error(MATRIX_CANARY) }), { agentError: failure("matrix_thrown") });
/** A thrown value every inspection of which throws `text`: provider text by default, or a store's own message. */
export function hostile(text = MATRIX_CANARY) {
  const trap = (): never => { throw new Error(text); };
  return new Proxy(new Error(text), { getPrototypeOf: trap, setPrototypeOf: trap, isExtensible: trap, preventExtensions: trap,
    getOwnPropertyDescriptor: trap, defineProperty: trap, has: trap, get: trap, set: trap, deleteProperty: trap, ownKeys: trap });
}
/** The host's own error class, its metadata, the provider's metadata and its cause each throwing `text` when read. */
export function nested(text = MATRIX_CANARY) {
  const trap = (): never => { throw new Error(text); };
  const metadata = { get category(): never { return trap(); }, code: "matrix_nested", message: text, get recovery(): never { return trap(); } };
  const error = new AgentHostError("agent_host_provider_failed", text);
  Object.defineProperty(error, "failure", { value: metadata });
  Object.defineProperty(error, "agentError", { get: () => metadata });
  Object.defineProperty(error, "cause", { get: trap });
  return error;
}
/** Whether a cell throws, and the value it throws. */
const throwing = (cell: Cell) => cell === "thrown" || cell === "hostile" || cell === "nested";
const raised = (cell: Cell) => cell === "hostile" ? hostile() : cell === "nested" ? nested() : thrown();
const untilAborted = (signal: AbortSignal | undefined) => new Promise<never>((_, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});

/**
 * Only the target's first native call is scripted (a retry or confirmation target scripts the call after the first, which
 * fails or is accepted); every later call, such as the host's own recovery, behaves as the fake does. `heldTurn` holds a
 * turn without a request after it starts, until a definitive interruption lets it complete or a successful close ends it;
 * a pending session call, too, is released only by a successful close. `failingCloses` fails that many first closes, the
 * runtime's own close after a failed one included.
 */
export function createMatrixProvider(target: Target, cell: Cell, options: Readonly<{ heldTurn?: boolean; failingCloses?: number }> = {}) {
  const base = createFakeAgentProvider().capabilities;
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] },
    ...(options.heldTurn === true ? { capabilities: { ...base, requests: { ...base.requests, approval: { kind: "unsupported" } } } } : {}) });
  const live = new Map<string, number>();
  const throws = throwing(cell);
  const raise = () => raised(cell);
  const liveAtRelease: string[][] = [];
  const closed = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  let scripted = false;
  let closeFailures = target === "close_retry" ? 1 : options.failingCloses ?? 0;
  let failNextDispose = false;
  /** Closes started since the last successful one: in flight, or failed with the session still live. */
  const closes = { unsettled: 0 };
  const begin = (name: string) => { live.set(name, (live.get(name) ?? 0) + 1); };
  const end = (name: string) => {
    const count = (live.get(name) ?? 0) - 1;
    if (count <= 0) live.delete(name); else live.set(name, count);
  };
  const aimed = (name: Target) => name === target && !scripted && (scripted = true);
  /** Runs the target's call under `cell`: it is live until it returns, and an uncertain one leaves `effect` live until its teardown. */
  async function operate<Receipt>(name: Target, released: () => Promise<unknown>, receipts: Readonly<{ settled: () => Receipt | Promise<Receipt>;
    refused?: Receipt; accepted?: Receipt; effect?: string; afterRelease?: () => Receipt | Promise<Receipt> }>): Promise<Receipt> {
    if (!aimed(name)) return receipts.settled();
    begin(name);
    try {
      if (cell === "refused" && receipts.refused !== undefined) return receipts.refused;
      if ((cell === "accepted" || throws) && receipts.effect !== undefined) begin(receipts.effect);
      if (cell === "accepted" && receipts.accepted !== undefined) return receipts.accepted;
      if (throws) throw raise();
      if (cell === "pending") {
        await released();
        if (receipts.afterRelease !== undefined) return await receipts.afterRelease();
        throw thrown();
      }
      return await receipts.settled();
    } finally {
      end(name);
    }
  }
  const core = { begin, end, live, operate, failure, thrown, cell, target, aimed, throws, raise };

  const session = (inner: AgentProviderSession): AgentProviderSession => {
    begin("session");
    let open = true;
    const { interruption, steering } = inner;
    return { ...inner,
      startTurn(input) {
        if (aimed("turn") && cell === "refused") throw thrown();
        const execution = inner.startTurn(input);
        const turnScripted = target === "turn" && scripted && cell !== "refused";
        return { ...execution,
          outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
            begin("turn");
            try {
              for await (const output of execution.outputs) {
                yield output;
                if (turnScripted && throws) throw raise();
                if ((turnScripted && cell === "pending") || options.heldTurn === true) {
                  if (await Promise.race([closed.promise.then(() => "closed"), interrupted.promise]) === "closed") return;
                }
              }
            } finally {
              end("turn");
            }
          })(),
          async resolveRequest(resolveInput) {
            const name = resolveInput.resolution.disposition === "canceled" ? "deadline" : "answer";
            return operate(name, () => closed.promise, {
              settled: () => execution.resolveRequest(resolveInput),
              refused: { status: "rejected", requestState: "pending", error: failure("matrix_refused") },
              accepted: { status: "delivery_uncertain", error: failure("matrix_uncertain") },
              afterRelease: () => ({ status: "rejected", requestState: "unavailable", error: failure("matrix_released") }),
            });
          } };
      },
      interruption: interruption.kind !== "supported" ? interruption : { kind: "supported", interruptTurn: (input) => operate<AgentProviderTurnInterruptionResult>(
        "interrupt", () => closed.promise, {
        settled: async () => {
          const receipt = await interruption.interruptTurn(input);
          interrupted.resolve();
          return { ...receipt, status: "completed" };
        },
        refused: { status: "failed", error: failure("matrix_refused") },
        accepted: { status: "accepted" },
        afterRelease: () => ({ status: "completed" }),
      }) },
      steering: steering.kind !== "supported" ? steering : { kind: "supported", steerTurn: (input) => operate("steer", () => closed.promise, {
        settled: () => steering.steerTurn(input),
        refused: { status: "rejected", error: failure("matrix_refused") },
        accepted: { status: "delivery_uncertain", error: failure("matrix_uncertain") },
        effect: "effect:steering",
        afterRelease: () => ({ status: "rejected", error: failure("matrix_released") }),
      }) },
      async close(input) {
        if (open) closes.unsettled += 1;
        if (closeFailures > 0) {
          closeFailures -= 1;
          throw thrown();
        }
        if ((aimed("close") || aimed("close_retry")) && throws) throw raise();
        await inner.close(input);
        closed.resolve();
        live.delete("effect:steering");
        if (open) end("session");
        closes.unsettled = 0;
        open = false;
      },
    };
  };

  const second = parseAgentInstanceId("matrix:second");
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    if (definition.instanceId === second && aimed("materialize") && cell !== "settled") {
      failNextDispose = throws;
      throw cell === "refused" ? thrown() : raise();
    }
    const instance = await fake.driver.materialize(definition);
    const { adapter, configuration, authenticationState } = instance;
    if (adapter.resumption.kind !== "supported" || adapter.branching.kind !== "through_turn" || adapter.authentication.kind !== "supported"
      || !configuration || !authenticationState) {
      throw new Error("The matrix fake resumes, branches, signs in and publishes its catalog.");
    }
    const { resumption, branching } = adapter;
    const name = `instance:${definition.instanceId}`;
    begin(name);
    const opening = (how: "open" | "resume" | "branch", openingInput: Parameters<typeof adapter.createSession>[0], make: () => Promise<AgentProviderSession>) =>
      cell === "refused" && target === how && aimed(how) ? Promise.reject(hostile())
        : operate(how, () => Promise.resolve(), { settled: async () => session(await make()) }).catch(async (error: unknown) => {
          if (!throws || target !== how) throw error;
          const opened = await make();
          begin("session");
          throw createAgentProviderSessionCleanupError({ providerKey: fake.definition.providerKey, openingInput, errors: [error],
            async retryCleanup() { await opened.close({ reason: "error" }); end("session"); } });
        });
    return { ...instance,
      configuration: { ...configuration, listConfiguration: (input) => operate("catalog", () => untilAborted(input?.signal), {
        settled: () => configuration.listConfiguration(input) }) },
      authenticationState: { read: (input) => operate("account", () => untilAborted(input?.signal), { settled: () => authenticationState.read(input) }) },
      async dispose() {
        liveAtRelease.push([...live.keys()].filter((key) => !key.startsWith("instance:")));
        if (failNextDispose) {
          failNextDispose = false;
          throw thrown();
        }
        if (aimed("release") && throws) throw raise();
        await instance.dispose();
        end(name);
      },
      adapter: { ...adapter,
        createSession: (input) => opening("open", input, async () => adapter.createSession(input)),
        resumption: { kind: "supported", resumeSession: (input) => opening("resume", input as never, async () => resumption.resumeSession(input)) },
        branching: { kind: "through_turn", branchSession: (input) => opening("branch", input as never, async () => branching.branchSession(input)) },
        authentication: matrixAuthentication(core, adapter.authentication as Extract<AgentProviderAuthentication, { kind: "supported" }>),
      },
    };
  } };
  return { fake, driver, live, liveAtRelease, closes, second: { ...fake.definition, instanceId: second } };
}

export type MatrixProvider = ReturnType<typeof createMatrixProvider>;
export type MatrixCore = Readonly<{
  begin: (name: string) => void;
  end: (name: string) => void;
  live: Map<string, number>;
  operate: <Receipt>(name: Target, released: () => Promise<unknown>, receipts: Readonly<{ settled: () => Receipt | Promise<Receipt>;
    refused?: Receipt; accepted?: Receipt; effect?: string; afterRelease?: () => Receipt | Promise<Receipt> }>) => Promise<Receipt>;
  failure: typeof failure;
  thrown: typeof thrown;
  throws: boolean;
  raise: () => unknown;
  cell: Cell;
  target: Target;
  aimed: (name: Target) => boolean;
}>;
