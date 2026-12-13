// ------------------------------------------------------------------------------------------------
//                matrixRows.ts - The outcome matrix's rows: each public operation and the native call it reaches
// ------------------------------------------------------------------------------------------------

import {
  createAgentHost,
  type AgentHost,
  type AgentHostLimits,
  type AgentHostSession,
  type AgentSessionStore,
} from "../../src/index.js";
import { cwd } from "../fixtures.js";
import type { Cell, MatrixProvider, Target } from "./matrixProvider.js";

export const SESSION = "matrix:session";
export const REQUEST_TIMEOUT_MS = 30;

export interface Run {
  readonly provider: MatrixProvider;
  readonly host: AgentHost;
  readonly instanceId: string;
  readonly store: AgentSessionStore;
  /** Hosts an operation created, which the cell disposes like its own. */
  readonly hosts: AgentHost[];
  session?: AgentHostSession;
  flowId?: string;
  code?: string;
  turnId?: string;
  cleanup?: unknown;
}

/**
 * Each row: the public operation, the native call it reaches, what must not be live when it fulfills, and the cells that
 * cannot occur with the reason. Disposal is the recovery for every cell, and `retryCleanup` runs for every cleanup owner.
 */
export interface Row {
  readonly operation: string;
  readonly target: Target;
  readonly prepare?: (run: Run) => Promise<void>;
  readonly act: (run: Run) => Promise<unknown>;
  readonly settledBy?: readonly string[];
  readonly inapplicable?: Partial<Record<Cell, string>>;
  readonly waitMs?: number;
  readonly limits?: AgentHostLimits;
  /** The turn runs without a request and is held after it starts, so a steer or an interruption reaches the provider. */
  readonly held?: true;
  /** How many of the session's first native closes fail, whatever the cell. */
  readonly failingCloses?: number;
  /** The operation returns while a reader the host owns keeps the native work; admission must refuse beside it instead. */
  readonly owned?: true;
  /** The operation settles within its request deadlines, before any teardown the test starts. */
  readonly bounded?: true;
  /** The session id an opening claims: once it settled and its cleanup was retried, the id is free or holds a session. */
  readonly opening?: string;
}

const open = async (run: Run) => { run.session = await run.host.openSession({ instanceId: run.instanceId, cwd, sessionId: SESSION }); };
const ranTurn = async (run: Run) => {
  await open(run);
  run.turnId = (await run.session!.run("Run.", { onRequest: async () => null })).turnId;
};
/** A turn without a request, held after it starts: only an interruption, a steer or a close moves it on. */
const heldTurn = async (run: Run) => {
  await open(run);
  const started = Promise.withResolvers<void>();
  void run.session!.run("Hold.", { onEvent: (event) => { if (event.type === "turn.started") started.resolve(); } }).catch(() => undefined);
  await started.promise;
};
/** A turn whose request the host cancels, the cancel then staying with the harness, which the runtime admits only before a close. */
const cancelingTurn = async (run: Run) => {
  await open(run);
  void run.session!.run("Cancel.", { onRequest: async () => null }).catch(() => undefined);
  while (!run.provider.live.has("deadline")) await new Promise<void>((resolve) => setImmediate(resolve));
};
/** A turn whose request the application has not answered: only a teardown ends it. */
const awaitedRequest = async (run: Run) => {
  await open(run);
  const requested = Promise.withResolvers<void>();
  void run.session!.run("Wait.", { onRequest: async (_request, signal) => {
    requested.resolve();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return null;
  } }).catch(() => undefined);
  await requested.promise;
};
/** A record another host left in the store, for a resume. */
const storedRecord = async (run: Run) => {
  const first = await createAgentHost({ drivers: [run.provider.driver], instances: [run.provider.fake.definition], store: run.store });
  await first.openSession({ instanceId: run.instanceId, cwd, sessionId: SESSION });
  await first.dispose();
};
const waitingLogin = async (run: Run) => {
  const started = await run.host.startAuthentication(run.instanceId, { flow: "terminal" });
  run.flowId = started.flowId!;
  for await (const state of run.host.watchAuthentication(run.instanceId)) {
    if (state.phase !== "waiting") continue;
    run.code = state.interaction?.kind === "terminal" ? /code (\S+) to/u.exec(state.interaction.output)?.[1] : undefined;
    break;
  }
};
const NO_RECEIPT = "the provider call has no receipt: it returns or throws";
const NO_TEARDOWN = "it is itself a teardown, which the host always joins and never aborts";
const OPENING = "an opening has no teardown until it returns; disposal joins it";
const READ_THROW = "a read that throws changed nothing: it is a refusal";
const NEEDS_PENDING = "the row's teardown dependency exists only while this call is still with the harness";
const PENDING_ONLY = { settled: NEEDS_PENDING, refused: NEEDS_PENDING, accepted: NEEDS_PENDING, thrown: NEEDS_PENDING,
  hostile: NEEDS_PENDING, nested: NEEDS_PENDING };
const NO_STORE_RECEIPT = "a store call has no receipt: it resolves or rejects";
const STORE_WAITS = "a store call has no teardown: the host waits for it, as the store contract allows";

export const ROWS: readonly Row[] = [
  { operation: "openSession", target: "open", opening: SESSION, inapplicable: { accepted: NO_RECEIPT, pending: OPENING },
    act: (run) => run.host.openSession({ instanceId: run.instanceId, cwd, sessionId: SESSION }) },
  { operation: "resumeSession", target: "resume", opening: SESSION, inapplicable: { accepted: NO_RECEIPT, pending: OPENING },
    prepare: storedRecord, act: (run) => run.host.resumeSession(SESSION) },
  { operation: "branch", target: "branch", opening: "matrix:branch", inapplicable: { accepted: NO_RECEIPT, pending: OPENING }, prepare: ranTurn,
    act: (run) => run.session!.branch!({ throughTurnId: run.turnId!, sessionId: "matrix:branch" }) },
  { operation: "run", target: "turn", settledBy: ["turn"], inapplicable: { accepted: "a turn's outputs carry no receipt" },
    prepare: open, act: (run) => run.session!.run("Run.", { onRequest: async () => null }) },
  { operation: "stream", target: "turn", settledBy: ["turn"], inapplicable: { accepted: "a turn's outputs carry no receipt" },
    prepare: open, act: async (run) => { for await (const _event of run.session!.stream("Stream.", { onRequest: async () => null })); } },
  { operation: "steer", target: "steer", held: true, prepare: heldTurn, act: (run) => run.session!.steer!({ parts: [{ type: "text", text: "Steer." }] }) },
  { operation: "interrupt", target: "interrupt", settledBy: ["turn"], held: true, bounded: true, waitMs: 250,
    limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS }, prepare: heldTurn, act: (run) => run.session!.interrupt() },
  { operation: "interrupt, its first closes failing", target: "interrupt", settledBy: ["turn"], held: true, bounded: true, waitMs: 250,
    failingCloses: 2, limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS }, prepare: heldTurn, act: (run) => run.session!.interrupt() },
  { operation: "close during a running turn", target: "close", settledBy: ["session"], held: true, bounded: true,
    inapplicable: { refused: NO_RECEIPT, accepted: NO_RECEIPT, pending: NO_TEARDOWN }, prepare: heldTurn, act: (run) => run.session!.close() },
  { operation: "close beside the host's pending cancel, its first closes failing", target: "deadline", bounded: true, failingCloses: 2, limits: {},
    inapplicable: PENDING_ONLY, prepare: cancelingTurn, act: (run) => run.session!.close() },
  { operation: "close while a request awaits the application, its first closes failing", target: "deadline", bounded: true, failingCloses: 2, limits: {},
    inapplicable: PENDING_ONLY, prepare: awaitedRequest, act: (run) => run.session!.close() },
  { operation: "request answer", target: "answer", settledBy: ["turn"], waitMs: 250, bounded: true, prepare: open,
    act: (run) => run.session!.run("Answer.", { onRequest: async (request) => request.requestKind === "approval"
      ? { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId } : null }) },
  { operation: "request deadline", target: "deadline", settledBy: ["turn"], waitMs: 250, bounded: true, prepare: open,
    act: (run) => run.session!.run("Leave it unanswered.") },
  { operation: "close", target: "close", settledBy: ["session"],
    inapplicable: { refused: NO_RECEIPT, accepted: NO_RECEIPT, pending: NO_TEARDOWN }, prepare: open, act: (run) => run.session!.close() },
  { operation: "dispose", target: "close", settledBy: ["session"],
    inapplicable: { refused: NO_RECEIPT, accepted: NO_RECEIPT, pending: NO_TEARDOWN }, prepare: open, act: (run) => run.host.dispose() },
  { operation: "retryCleanup after a failed close", target: "close_retry", settledBy: ["session"],
    inapplicable: { refused: NO_RECEIPT, accepted: NO_RECEIPT, pending: NO_TEARDOWN },
    prepare: async (run) => {
      await open(run);
      run.cleanup = await run.session!.close().then(() => undefined, (error: unknown) => error);
    },
    act: (run) => (run.cleanup as { retryCleanup: () => Promise<void> }).retryCleanup() },
  { operation: "startAuthentication", target: "login", owned: true, inapplicable: { accepted: "a login's outputs carry no receipt" },
    act: (run) => run.host.startAuthentication(run.instanceId, { flow: "terminal" }) },
  { operation: "respondToAuthentication", target: "respond", settledBy: ["input@"], prepare: waitingLogin,
    act: (run) => run.host.respondToAuthentication(run.instanceId, { flowId: run.flowId!, input: { kind: "terminal", data: run.code ?? "" } }) },
  { operation: "cancelAuthentication", target: "cancel", settledBy: ["login"], prepare: waitingLogin,
    act: (run) => run.host.cancelAuthentication(run.instanceId, run.flowId!) },
  { operation: "dispose during login", target: "cancel", settledBy: ["login"], prepare: waitingLogin, act: (run) => run.host.dispose() },
  { operation: "signOut", target: "sign_out", settledBy: ["sign-out"], act: (run) => run.host.signOut(run.instanceId) },
  { operation: "signOut confirmation", target: "sign_out_confirm", settledBy: ["sign-out"],
    inapplicable: { pending: "a confirmation is a teardown the host joins and never aborts" },
    prepare: async (run) => { await run.host.signOut(run.instanceId).catch(() => undefined); }, act: (run) => run.host.signOut(run.instanceId) },
  { operation: "listConfiguration", target: "catalog", inapplicable: { accepted: NO_RECEIPT, thrown: READ_THROW },
    act: (run) => run.host.listConfiguration(run.instanceId) },
  { operation: "getAuthentication", target: "account", inapplicable: { accepted: NO_RECEIPT, thrown: READ_THROW },
    act: (run) => run.host.getAuthentication(run.instanceId) },
  { operation: "createAgentHost (registry materialization)", target: "materialize",
    inapplicable: { accepted: NO_RECEIPT, pending: "a construction has no teardown until it returns" },
    act: async (run) => {
      const created = await createAgentHost({ drivers: [run.provider.driver], instances: [run.provider.fake.definition, run.provider.second] });
      run.hosts.push(created);
      return created;
    } },
  { operation: "openSession (store save)", target: "save", opening: SESSION, inapplicable: { accepted: NO_STORE_RECEIPT, pending: STORE_WAITS },
    act: (run) => run.host.openSession({ instanceId: run.instanceId, cwd, sessionId: SESSION }) },
  { operation: "resumeSession (store load)", target: "load", opening: SESSION, prepare: storedRecord, act: (run) => run.host.resumeSession(SESSION),
    inapplicable: { refused: "a load has no refusal: a missing record resolves null", accepted: NO_STORE_RECEIPT, pending: STORE_WAITS } },
  { operation: "resumeSession (store record)", target: "record", opening: SESSION, prepare: storedRecord, act: (run) => run.host.resumeSession(SESSION),
    inapplicable: { refused: NO_STORE_RECEIPT, accepted: NO_STORE_RECEIPT, thrown: "a returned record cannot throw; only its reads can",
      pending: STORE_WAITS } },
  { operation: "close (store delete)", target: "delete", prepare: open, act: (run) => run.session!.close(),
    inapplicable: { accepted: NO_STORE_RECEIPT, pending: STORE_WAITS } },
  { operation: "dispose (registry release)", target: "release",
    inapplicable: { refused: NO_RECEIPT, accepted: NO_RECEIPT, pending: "an instance's dispose is the host's last teardown; nothing releases it" },
    act: (run) => run.host.dispose() },
];
