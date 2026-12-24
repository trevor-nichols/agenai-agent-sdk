// ------------------------------------------------------------------------------------------------
//                loginWorld.ts - Login attempts' world for the exhaustive enumerator, judged by the login model
// ------------------------------------------------------------------------------------------------

import { mock } from "node:test";

import { AgentHostCleanupError, createAgentHost, type AgentHostAuthenticationState } from "../../../src/index.js";
import type { World } from "./enumerate.js";
import { applyRelease, createLatches, releases, settle, type Latch } from "./latches.js";
import { checkDispatch, checkResult, checkState, codeOf, expirable, owned, type Decisions, type LoginCall } from "./loginModel.js";
import { LOGIN_VALUES, scriptedLogin, type LoginLatch, type NativeAttempt } from "./loginProvider.js";
import { fakeDriver } from "./scriptedDriver.js";
import { FINISH, reached } from "./reach.js";

/**
 * A login waiting at its prompt; the same with typed input in flight; a signed-in instance with no login; typed input in
 * flight where every receipt shape the runtime validates is offered; a signed-in instance whose account reads go through
 * its readiness, as one without an authentication-state port; typed input in flight while the reader's and the receipts'
 * newer prompts disable and enable input.
 */
export const LOGIN_PREFIXES = ["waiting", "input", "signed_in", "receipts", "readiness", "prompts", "discovery"] as const;
export const LOGIN_TIMEOUT_MS = 60_000;
export const LOGIN_COMMANDS = ["respond", "respond#2", "cancel", "start", "expire", "read", "read-abort", "catalog", "catalog-abort",
  "sign_out", "dispose", "retry", "methods", "method-deadline"] as const;
/** Teardowns dispatch at once and settle, or expose their cleanup owner, without waiting for any deadline. */
const TEARDOWNS = ["dispose", "cancel", "retry"];
const TRACE = process.env.AGENT_HOST_ENUMERATION_TRACE === "1";

/** Newer prompts, offered only where typed input is in flight beside them. */
const PROMPTS = new Set(["disable", "command", "bare", "completed+prompt", "completed+stale"]);
/** The receipts a prefix offers: the full shapes in `receipts` and `signed_in`, one of each kind of outcome elsewhere. */
const valuesFor = (prefix: string) => (kind: LoginLatch): readonly string[] => {
  if (prefix === "prompts") {
    const prompts: Partial<Record<LoginLatch, readonly string[]>> = { reader: ["disable", "command", "bare", "completed", "end"],
      input: ["completed+prompt", "completed+stale", "completed", "accepted"], cancel: ["canceled", "completed"] };
    return prompts[kind] ?? LOGIN_VALUES[kind];
  }
  if (prefix === "receipts") return kind === "reader" ? ["completed", "end", "throw"] : LOGIN_VALUES[kind].filter((value) => !PROMPTS.has(value));
  if (kind === "input") return ["completed", "completed+progress", "accepted", "failed", "throw"];
  if (kind === "cancel") return ["canceled", "completed", "completed+progress", "accepted", "failed", "throw"];
  return LOGIN_VALUES[kind].filter((value) => !PROMPTS.has(value));
};
const commandsFor = (prefix: string): readonly string[] => {
  if (prefix === "discovery") return ["methods", "method-deadline"];
  if (prefix === "signed_in") return ["sign_out", "read", "read-abort", "catalog", "catalog-abort", "dispose"];
  if (prefix === "readiness") return ["read", "read-abort", "catalog", "dispose"];
  if (prefix === "receipts") return ["cancel", "expire", "dispose"];
  if (prefix === "prompts") return ["respond#2", "cancel", "dispose"];
  return ["respond", "respond#2", "cancel", "start", "expire", "read", "read-abort", "dispose"];
};

export async function loginWorld(prefix: string): Promise<World> {
  const latches = createLatches();
  const violations: string[] = [];
  const decisions: Decisions = new Map();
  const respondNow = () => issueNow("respond", { target: latest, data: "code-1\n" });
  const signedIn = prefix === "signed_in" || prefix === "readiness";
  const { native, install, login } = scriptedLogin(latches, signedIn ? "authenticated" : "unauthenticated", {
    dispatched: (kind, attemptId) => violations.push(...checkDispatch(native, kind, attemptId)),
    validating: () => { if (!used.has("respond")) respondNow(); },
    values: valuesFor(prefix),
  });
  let picker: Promise<void> | undefined;
  const { driver, definition } = fakeDriver({ authentication: { flows: ["terminal"] } }, (instance) => {
    const installed = install(instance, { readiness: prefix === "readiness", catalog: true });
    if (prefix !== "discovery") return installed;
    return { ...installed, adapter: { ...installed.adapter, authentication: { ...login, async listMethods() {
      reached("AgentProviderAuthentication.listMethods");
      await picker;
      return [{ flow: "terminal", methodId: "work", label: "Work" }] as const;
    } } } };
  });
  const host = await createAgentHost({ drivers: [driver], instances: [definition], limits: { authenticationTimeoutMs: LOGIN_TIMEOUT_MS } });
  const id = definition.instanceId;
  const calls: LoginCall[] = [];
  const owners: { readonly owner: AgentHostCleanupError; retried: boolean; readonly disposal: boolean }[] = [];
  /** The host's disposals: each dispose call, and each retry of an owner a disposal exposed, which disposes again. */
  const disposals = new WeakSet<object>();
  const used = new Set<string>();
  let latest = "";

  const observe = (state: AgentHostAuthenticationState, source: string) => {
    for (const rule of checkState(native, latches.now(), state, decisions)) violations.push(`${rule} <- ${source}`);
  };
  const settled = (call: LoginCall) => {
    const { ok, value, error } = call.settled!;
    if (TRACE) process.stdout.write(`${call.operation} ${ok ? `${(value as { phase?: string } | undefined)?.phase} ${(value as { flowId?: string } | undefined)?.flowId}` : codeOf(error)}\n`);
    if (ok && value !== undefined && typeof value === "object" && "phase" in (value as object)) observe(value as AgentHostAuthenticationState, call.operation);
    if (ok && (call.operation === "start" || call.operation === "login")) latest = (value as AgentHostAuthenticationState).flowId ?? latest;
    violations.push(...checkResult(native, call));
    if (!ok && error instanceof AgentHostCleanupError) owners.push({ owner: error, retried: false, disposal: disposals.has(call) });
  };
  /** Enters a public call in this tick; `issue` enters it on the next microtask, as an application would. */
  const issueNow = (operation: string, detail: Omit<LoginCall, "operation">, start = () => host.respondToAuthentication(id,
    { flowId: detail.target!, input: { kind: "terminal", data: detail.data! } }) as Promise<unknown>) => {
    used.add(operation);
    const unconfirmed = native.signingOut && native.signOutsInFlight === 0 && ![...native.attempts.values()].some(owned);
    const call: LoginCall = { operation, ...detail, attemptsAtIssue: [...native.attempts.keys()],
      ...((operation === "dispose" || operation === "retry") && unconfirmed ? { signOutsBefore: native.signOutDispatches } : {}),
      ...(detail.target === undefined ? {} : { ownedBefore: unsettled(detail.target), acceptingBefore: native.attempts.get(detail.target)?.accepting === true }) };
    calls.push(call);
    let running: Promise<unknown>;
    try { running = start(); } catch (error) { running = Promise.reject(error); }
    void running.then((value) => { call.settled = { ok: true, value }; settled(call); },
      (error: unknown) => { call.settled = { ok: false, error }; settled(call); });
    return call;
  };
  const issue = (operation: string, start: () => Promise<unknown>, detail: Omit<LoginCall, "operation"> = {}) =>
    issueNow(operation, detail, () => Promise.resolve().then(start));
  /** The attempt's native work the host has no settled receipt for: an owner from before a command may legitimately be its owner. */
  const unsettled = (attemptId: string) => {
    const known = native.attempts.get(attemptId);
    return known !== undefined && (known.inputLive || known.unproven || known.cancelsInFlight > 0);
  };
  const watching = new AbortController();
  /** The disposals issued before the watcher ended on its own: one of them must be the host's successful disposal. */
  let watchEnded: readonly LoginCall[] | undefined;
  void (async () => {
    try {
      for await (const state of host.watchAuthentication(id, watching.signal)) observe(state, "published");
    } finally {
      if (!watching.signal.aborted) watchEnded ??= calls.filter((call) => disposals.has(call));
    }
  })().catch(() => undefined);

  /** What a contract-keeping harness settles on its own; typed input waits for a definitive cancel, a reader for its abort. */
  const canonical = (latch: Latch): string | undefined => {
    if (latch.kind === "cancel") return "canceled";
    if (latch.kind === "reader") return latch.aborted ? "end" : undefined;
    if (latch.kind === "cleanup") return "success";
    if (latch.kind === "read" || latch.kind === "catalog") return "ok";
    if (latch.kind === "sign_out") return "completed";
    return [...native.attempts.values()].some((each) => each.canceledAt !== undefined) ? "failed" : undefined;
  };
  const drain = async () => {
    for (let round = 0; round < 80; round += 1) {
      await settle();
      const latch = latches.pending.find((candidate) => canonical(candidate) !== undefined);
      if (latch === undefined) return;
      latch.release(canonical(latch)!);
    }
  };
  const start = async (operation = "login") => {
    const started = issue(operation, () => host.startAuthentication(id, { flow: "terminal" }));
    await settle();
    return started;
  };
  const respond = (operation: string) => issue(operation, () => host.respondToAuthentication(id,
    { flowId: latest, input: { kind: "terminal", data: operation === "respond" ? "code-1\n" : "code-2\n" } }),
  { target: latest, data: operation === "respond" ? "code-1\n" : "code-2\n" });

  issue("initial-read", () => host.getAuthentication(id));
  await settle();
  latches.find("read")!.release("ok");
  await settle();
  if (!signedIn && prefix !== "discovery") await start();
  if (prefix === "input" || prefix === "receipts" || prefix === "prompts") {
    respond("respond");
    await settle();
  }

  return {
    enabled() {
      const commands = commandsFor(prefix).filter((event) => !used.has(event) && (event !== "respond#2" || used.has("respond")));
      const offered = releases(latches).filter((event) => event !== "reader=completed+respond" || !used.has("respond"));
      return [...offered, ...commands, ...(owners.some((each) => !each.retried) ? ["retry"] : [])];
    },
    async apply(event) {
      if (!applyRelease(latches, event)) {
        used.add(event);
        latches.advance();
        if (event === "methods") {
          const methods = await host.listAuthenticationMethods(id);
          if (methods?.[0]?.methodId !== "work") violations.push("missing-login-method");
        } else if (event === "method-deadline") {
          const late = Promise.withResolvers<void>();
          picker = late.promise;
          const call = await start();
          mock.timers.tick(LOGIN_TIMEOUT_MS);
          await settle();
          if (!call.settled || call.settled.ok || codeOf(call.settled.error) !== "agent_host_authentication_failed") {
            violations.push("unbounded-method-discovery");
          }
          picker = undefined;
          late.resolve();
          await settle();
          if (native.attempts.size > 0) violations.push("late-method-started-login");
        } else if (event === "respond" || event === "respond#2") respond(event);
        else if (event === "cancel") issue("cancel", () => host.cancelAuthentication(id, latest), { target: latest });
        else if (event === "start") issue("start", () => host.startAuthentication(id, { flow: "terminal" }));
        else if (event === "expire") {
          for (const each of native.attempts.values()) if (expirable(each)) each.expired = true;
          mock.timers.tick(LOGIN_TIMEOUT_MS);
        } else if (event === "read") issue("read", () => host.getAuthentication(id));
        else if (event === "catalog") issue("catalog", () => host.listConfiguration(id));
        else if (event === "read-abort" || event === "catalog-abort") {
          const caller = new AbortController();
          issue(event, () => event === "read-abort" ? host.getAuthentication(id, caller.signal) : host.listConfiguration(id, caller.signal));
          await settle();
          caller.abort(new Error("The application stopped waiting."));
        } else if (event === "sign_out") issue("sign_out", () => host.signOut(id));
        else if (event === "dispose") disposals.add(issue("dispose", () => host.dispose()));
        else if (event === "retry") {
          const next = owners.find((each) => !each.retried)!;
          next.retried = true;
          const retry = issue("retry", () => next.owner.retryCleanup());
          if (next.disposal) disposals.add(retry);
        }
      }
      await settle();
    },
    async finish() {
      await drain();
      reached(FINISH);
      for (const call of calls) if (call.settled === undefined && TEARDOWNS.includes(call.operation)) violations.push(`teardown-waits-for-time <- ${call.operation}`);
      for (const each of native.attempts.values()) if (expirable(each)) each.expired = true;
      mock.timers.tick(LOGIN_TIMEOUT_MS);
      await drain();
      /**
       * The deadline runs while the host owns typed input, or while an attempt whose reader threw is undecided, so it canceled
       * any attempt whose input the harness still holds, and any whose reader threw with no outcome and no definitive cancel.
       */
      const unresolved = (each: NativeAttempt) => each.threw === true && each.terminal === undefined && each.canceledAt === undefined;
      for (const each of native.attempts.values()) if ((each.inputLive || unresolved(each)) && each.cancels === 0) violations.push("login-outlived-expiry");
      /** The harness confirmed every attempt ended: a definitive cancel, or a reader that ended without throwing. */
      const confirmed = (each: NativeAttempt) => !owned(each) && (each.canceledAt !== undefined || !each.unproven);
      const quiet = latches.pending.length === 0 && [...native.attempts.values()].every(confirmed) && !native.signingOut;
      if (quiet && !used.has("dispose")) {
        const probe = await start();
        if (probe.settled?.ok === false && codeOf(probe.settled.error) !== "agent_host_disposed") violations.push("login-refused-after-confirmed-cleanup");
      }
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
      if (watchEnded !== undefined && !watchEnded.some((call) => call.settled?.ok === true)) violations.push("watcher-ended-before-disposal");
      watching.abort();
      return violations;
    },
  };
}
