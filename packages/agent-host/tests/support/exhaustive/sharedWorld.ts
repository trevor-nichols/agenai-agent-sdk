// ------------------------------------------------------------------------------------------------
//                sharedWorld.ts - Sign-in beside session openings, the store and a running turn, for the enumerator
// ------------------------------------------------------------------------------------------------

import { mock } from "node:test";

import { AgentHostCleanupError, createAgentHost, type AgentHostAuthenticationState, type AgentHostSession } from "../../../src/index.js";
import type { World } from "./enumerate.js";
import { applyRelease, createLatches, releases, settle, type Latch } from "./latches.js";
import { checkDispatch, checkResult, checkState, expirable, type Decisions, type LoginCall } from "./loginModel.js";
import { scriptedLogin, type LoginLatch } from "./loginProvider.js";
import { fakeDriver } from "./scriptedDriver.js";
import { checkSharedDispatch, checkSharedResult, inFlight, type Opening, type SharedCall, type SharedTruth } from "./sharedModel.js";
import { FINISH, reached } from "./reach.js";
import { latchedStore } from "./sharedStore.js";
import { scriptedSessions, type TurnLatch } from "./turnProvider.js";

/**
 * A signed-in instance where sessions open beside sign-out and login; an opening whose native open and record save are
 * both held; a login started beside a session whose turn is running; a session the idle timer parked, beside a record an
 * earlier host stored, so a turn and a resumption both reopen natively.
 */
export const SHARED_PREFIXES = ["openings", "rollback", "login-turn", "parked", "stored"] as const;
export const SHARED_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  openings: ["open", "resume", "sign_out", "login", "dispose"],
  rollback: ["resume", "sign_out", "dispose"],
  "login-turn": ["open", "respond", "cancel", "dispose"],
  parked: ["run", "resume", "sign_out", "dispose"],
  stored: ["sign_out", "dispose"],
};
export const LOGIN_SUBSET: Readonly<Partial<Record<LoginLatch, readonly string[]>>> = { reader: ["completed", "end", "throw"], cleanup: ["success"],
  input: ["completed", "accepted", "failed"], cancel: ["canceled", "accepted", "failed"], sign_out: ["completed", "accepted", "failed"], read: ["ok"] };
export const TURN_SUBSET: Readonly<Record<TurnLatch, readonly string[]>> = { pull: ["complete", "throw"], turn_cleanup: ["success"],
  resolve: ["delivered"], interrupt: ["completed"], steer: ["delivered"], close: ["succeed", "fail"], open: ["ok", "fail", "cleanup"] };
const TIMEOUT_MS = 60_000;
const IDLE_MS = 1_000;
const STORED = "session:shared-stored";
const TURN_WORK = ["pull", "resolve", "close", "turn_cleanup"];
const TEARDOWNS = ["dispose", "cancel", "retry"];

export async function sharedWorld(prefix: string): Promise<World> {
  const latches = createLatches();
  const violations: string[] = [];
  const openings: Opening[] = [];
  const decisions: Decisions = new Map();
  const truth = (): SharedTruth => ({ login: native, sessions, openings, writing });
  const { native, install } = scriptedLogin(latches, prefix === "login-turn" ? "unauthenticated" : "authenticated", {
    dispatched: (kind, attemptId) => {
      violations.push(...checkDispatch(native, kind, attemptId), ...checkSharedDispatch(truth(), kind));
      if (kind !== "sign_out") return;
      for (const opening of openings) if (inFlight(truth(), opening)) opening.overlapped = true;
      const command = calls.findLast((call) => call.operation === "sign_out" && call.settled === undefined);
      if (command !== undefined) command.reached = true;
    },
    validating: () => {}, values: (kind) => LOGIN_SUBSET[kind]! });
  const pendingOpening = (sessionId: string) => openings.findLast((each) => each.sessionId === sessionId && !each.settled);
  const { sessions, wrap } = scriptedSessions(latches, { holdCleanup: false, holdOpen: true, values: (kind) => TURN_SUBSET[kind],
    dispatched: (kind, session, sessionId) => {
      violations.push(...checkSharedDispatch(truth(), kind, session?.sessionId ?? sessionId));
      const opening = pendingOpening(session?.sessionId ?? sessionId ?? "");
      if (kind === "open" && opening !== undefined) opening.dispatched = true;
      /** A reopened session that starts its turn was installed: its run goes on, but its opening is over. */
      if (kind === "turn" && opening?.kind === "reopen") opening.settled = true;
    },
    returned: (sessionId) => { const opening = pendingOpening(sessionId); if (opening !== undefined) opening.returned = true; } });
  const { store, records, writing, conflicted } = latchedStore(latches, prefix === "rollback" || prefix === "stored");
  const { driver, definition } = fakeDriver({ authentication: { flows: ["terminal"] } }, (instance) => install({ ...instance, adapter: wrap(instance.adapter) }));
  const host = await createAgentHost({ drivers: [driver], instances: [definition], store,
    limits: { authenticationTimeoutMs: TIMEOUT_MS, ...(prefix === "parked" ? { idleTtlMs: IDLE_MS } : {}) } });
  const id = definition.instanceId;
  const calls: (SharedCall & LoginCall)[] = [];
  const owners: { readonly owner: AgentHostCleanupError; retried: boolean; readonly disposal: boolean }[] = [];
  /** The host's disposals: each dispose call, and each retry of an owner a disposal exposed, which disposes again. */
  const disposals = new WeakSet<object>();
  const used = new Set<string>();
  let latest = "";

  const observe = (state: AgentHostAuthenticationState, source: string) => {
    for (const rule of checkState(native, latches.now(), state, decisions)) violations.push(`${rule} <- ${source}`);
  };
  /** The attempt's native work the host has no settled receipt for: an owner from before a command may legitimately be its owner. */
  const unsettled = (attemptId: string) => {
    const known = native.attempts.get(attemptId);
    return known !== undefined && (known.inputLive || known.unproven || known.cancelsInFlight > 0);
  };
  const issue = (operation: string, start: () => Promise<unknown>, detail: Omit<SharedCall & LoginCall, "operation"> = {}) => {
    const call: SharedCall & LoginCall = { operation, ...detail, attemptsAtIssue: [...native.attempts.keys()],
      ...(detail.target === undefined ? {} : { ownedBefore: unsettled(detail.target) }) };
    calls.push(call);
    const settled = () => {
      const { ok, value, error } = call.settled!;
      if (call.opening !== undefined) call.opening.settled = true;
      if (ok && value !== undefined && typeof value === "object" && "phase" in (value as object)) {
        observe(value as AgentHostAuthenticationState, operation);
        if (operation === "login") latest = (value as AgentHostAuthenticationState).flowId ?? latest;
      }
      violations.push(...checkSharedResult(truth(), call), ...checkResult(native, call).filter((rule) => !rule.startsWith("retry-")));
      if (!ok && error instanceof AgentHostCleanupError) owners.push({ owner: error, retried: false, disposal: disposals.has(call) });
    };
    void Promise.resolve().then(start).then((value) => { call.settled = { ok: true, value }; settled(); },
      (error: unknown) => { call.settled = { ok: false, error }; settled(); });
    return call;
  };
  const opening = (kind: Opening["kind"], sessionId: string): Opening => {
    const created: Opening = { sessionId, kind, dispatched: false, returned: false, overlapped: false, settled: false };
    openings.push(created);
    return created;
  };
  const open = () => {
    const sessionId = `session:shared-${openings.filter((each) => each.kind === "open").length + 1}`;
    return issue("open", () => host.openSession({ instanceId: id, cwd: "/workspace/shared", sessionId }), { opening: opening("open", sessionId) });
  };
  const resume = () => {
    const sessionId = prefix === "parked" || prefix === "stored" ? STORED : openings[0]?.sessionId ?? "session:shared-none";
    return issue("resume", () => host.resumeSession(sessionId), { opening: opening("resume", sessionId) });
  };
  let parked: AgentHostSession | undefined;
  const watching = new AbortController();
  /** The disposals issued before the watcher ended on its own: one of them must be the host's successful disposal. */
  let watchEnded: readonly SharedCall[] | undefined;
  void (async () => {
    try {
      for await (const state of host.watchAuthentication(id, watching.signal)) observe(state, "published");
    } finally {
      if (!watching.signal.aborted) watchEnded ??= calls.filter((call) => disposals.has(call));
    }
  })().catch(() => undefined);

  /** A contract-keeping harness and store settle every operation; typed input waits for a definitive cancel, a reader for its abort. */
  const canonical = (latch: Latch): string | undefined => {
    if (latch.kind === "reader") return latch.aborted ? "end" : undefined;
    if (latch.kind === "input") return [...native.attempts.values()].some((each) => each.canceledAt !== undefined) ? "failed" : undefined;
    if (latch.kind === "pull") return sessions.findLast((each) => each.turns > 0)?.closed === true ? "end" : "complete";
    return ({ cleanup: "success", cancel: "canceled", sign_out: "completed", read: "ok", close: "succeed", open: "ok", save: "ok", delete: "ok",
      resolve: "delivered", turn_cleanup: "success" } as Readonly<Record<string, string>>)[latch.kind];
  };
  const drain = async (kinds?: readonly string[]) => {
    for (let round = 0; round < 80; round += 1) {
      await settle();
      const latch = latches.pending.find((candidate) => (kinds === undefined || kinds.includes(candidate.kind)) && canonical(candidate) !== undefined);
      if (latch === undefined) return;
      latch.release(canonical(latch)!);
    }
  };

  issue("read", () => host.getAuthentication(id));
  await settle();
  latches.find("read")!.release("ok");
  await settle();
  if (prefix === "rollback") open();
  const release = async (kind: string, value: string) => {
    await settle();
    latches.pending.find((latch) => latch.kind === kind)!.release(value);
    await settle();
  };
  if (prefix === "parked" || prefix === "stored") {
    /** An earlier host on the same driver and store leaves the record, every native call and write it makes settled. */
    const until = async (work: Promise<unknown>) => {
      let done = false;
      void work.finally(() => { done = true; });
      while (!done) {
        await settle();
        const latch = latches.pending[0];
        if (latch !== undefined && !done) latch.release(({ close: "succeed" } as Readonly<Record<string, string>>)[latch.kind] ?? "ok");
      }
      await work;
    };
    const earlier = await createAgentHost({ drivers: [driver], instances: [definition], store });
    await until(earlier.openSession({ instanceId: id, cwd: "/workspace/shared", sessionId: STORED }));
    await until(earlier.dispose());
  }
  /** The owner the earlier host left on the stored record: a resume that does not install hands the record back to it. */
  let storedOwner: string | undefined;
  if (prefix === "stored") {
    storedOwner = (await records.load(STORED))?.owner;
    resume();
    await release("save", "ok");
  }
  if (prefix === "parked") {
    const first = open();
    await release("open", "ok");
    parked = first.settled!.value as AgentHostSession;
    mock.timers.tick(IDLE_MS);
    await release("close", "succeed");
  }
  if (prefix === "login-turn") {
    const first = open();
    await settle();
    latches.find("open")!.release("ok");
    await settle();
    issue("run", () => (first.settled!.value as AgentHostSession).run("Run beside the login."));
    await settle();
    issue("login", () => host.startAuthentication(id, { flow: "terminal" }));
  }
  await settle();

  return {
    enabled() {
      const commands = SHARED_COMMANDS[prefix]!.filter((event) => !used.has(event));
      return [...releases(latches), ...commands, ...(owners.some((each) => !each.retried) ? ["retry"] : [])];
    },
    async apply(event) {
      if (applyRelease(latches, event)) return settle();
      used.add(event);
      latches.advance();
      if (event === "open") open();
      else if (event === "resume") resume();
      else if (event === "run") issue("run", () => parked!.run("Run after parking."), { opening: opening("reopen", parked!.sessionId) });
      else if (event === "sign_out") issue("sign_out", () => host.signOut(id));
      else if (event === "login") issue("login", () => host.startAuthentication(id, { flow: "terminal" }));
      else if (event === "respond") issue("respond", () => host.respondToAuthentication(id, { flowId: latest, input: { kind: "terminal", data: "code-1\n" } }),
        { target: latest, data: "code-1\n" });
      else if (event === "cancel") issue("cancel", () => host.cancelAuthentication(id, latest), { target: latest });
      else if (event === "dispose") disposals.add(issue("dispose", () => host.dispose()));
      else if (event === "retry") {
        const next = owners.find((each) => !each.retried)!;
        next.retried = true;
        const retry = issue("retry", () => next.owner.retryCleanup());
        if (next.disposal) disposals.add(retry);
      }
      await settle();
    },
    async finish() {
      if (prefix === "login-turn") {
        await drain(TURN_WORK);
        const run = calls.find((call) => call.operation === "run");
        if (run?.settled === undefined && sessions[0]?.completed === true) violations.push("turn-waited-for-login");
      }
      await drain();
      reached(FINISH);
      for (const call of calls) if (call.settled === undefined && TEARDOWNS.includes(call.operation)) violations.push(`teardown-waits-for-time <- ${call.operation}`);
      for (const each of native.attempts.values()) if (expirable(each)) each.expired = true;
      mock.timers.tick(TIMEOUT_MS);
      await drain();
      disposals.add(issue("dispose", () => host.dispose()));
      await drain();
      for (let round = 0; round < 3; round += 1) {
        for (const each of owners.filter((candidate) => !candidate.retried)) {
          each.retried = true;
          const retry = issue("retry", () => each.owner.retryCleanup());
          if (each.disposal) disposals.add(retry);
        }
        await drain();
      }
      for (const call of calls) if (call.settled === undefined) violations.push(`call-never-settled <- ${call.operation}`);
      for (const call of calls.filter((each) => each.operation === "open" && each.settled?.ok === false)) {
        if (await records.load(call.opening!.sessionId) !== null) violations.push("record-outlived-rollback");
      }
      if (watchEnded !== undefined && !watchEnded.some((call) => call.settled?.ok === true)) violations.push("watcher-ended-before-disposal");
      const resumed = calls.find((call) => call.operation === "resume");
      /** A conflict is the store's evidence that another owner holds the record, so the host hands nothing back after one. */
      if (prefix === "stored" && resumed?.settled?.ok !== true && !conflicted(STORED) && (await records.load(STORED))?.owner !== storedOwner) {
        violations.push("record-left-to-refused-resume");
      }
      for (const sessionId of prefix === "parked" ? [STORED, parked!.sessionId] : prefix === "stored" ? [STORED] : []) {
        if (await records.load(sessionId) === null) violations.push("durable-record-lost");
      }
      watching.abort();
      return violations;
    },
  };
}
