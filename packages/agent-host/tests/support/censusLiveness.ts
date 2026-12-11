// ------------------------------------------------------------------------------------------------
//                censusLiveness.ts - Liveness, reuse and release rules over one seeded interleaving
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError } from "../../src/index.js";
import type { Call, CensusContext } from "./census.js";

const live = ({ provider }: CensusContext, kind: string, host: number, subject: string) =>
  provider.owners.some((work) => work.kind === kind && work.instance === host && work.subject === subject && work.until === undefined);
const gated = ({ provider }: CensusContext, host: number, subject: string) =>
  [...provider.pairs.waiting].some((label) => label.endsWith(`@${host}:${subject}`));

/** Rules judged in the moment a call settles. */
export function checkSettledCall(call: Call, context: CensusContext): void {
  const { provider, calls, record } = context;
  const { ok, error } = call.settled!;
  if (call.operation === "resume" && ok && call.reused && provider.liveFor(call.host, call.subject) === 0
    && calls.some((other) => other.operation === "run" && other.host === call.host && other.subject === call.subject && other.settled === undefined)) {
    record("session-reused-after-close", call);
  }
  if (call.operation === "run" && ok && live(context, "steer", call.host, call.subject)) record("turn-settled-beside-uncertain-steer", call);
  if (call.operation === "materialize" && call.subject === "startup" && !ok && !(error instanceof AgentHostCleanupError)
    && provider.materializations.some((made) => made.owner === call && !made.disposed)) {
    record("instance-orphaned-by-startup", call);
  }
}

/** A caller's abort settles its read at once, whatever the native read still does. */
export function checkStep({ calls, record }: CensusContext): void {
  for (const call of calls) {
    if (call.subject === "readiness" && call.aborted && call.settled === undefined) record("aborted-read-unsettled", call);
  }
}

/**
 * Once every deadline has passed and every native step was released: an interruption and a run whose request is open
 * have settled, no login flow is still running past its expiry, no cancel's own native call still waits on work the
 * host sends with it, and a cleanup retry a turn's own callback awaits has settled. A run stays exempt only while a pair
 * holds its session's native work on an operation no deadline sends, and a login command that only joins a login's own
 * slow cleanup is left to the application's teardown.
 */
export function checkDeadlines(context: CensusContext): void {
  const { provider, calls, states, record } = context;
  const latest = states.at(-1);
  /**
   * The deadline ends a login by starting its ending: the native cancel and the reader's abort, dispatched together. No
   * terminal phase is published while that ending is in flight, or once its cancel did not finish, which leaves the
   * attempt fenced until a finished cancel; either way the reader's abort was sent when its reader was still live.
   */
  const ending = (flowId: string) => provider.pending.some((latch) => latch.kind === "cancel" && latch.subject === flowId)
    || provider.leaked.has(flowId) || (provider.pairs.dispatches("cancel", flowId) > 0 && !provider.coveredAt.has(flowId));
  if (latest !== undefined && latest.flowId !== null && (latest.phase === "starting" || latest.phase === "waiting")) {
    if (!ending(latest.flowId)) record("login-outlived-expiry");
    else if (provider.cancelsBesideReader.has(latest.flowId) && provider.pairs.dispatches("abort", latest.flowId) === 0) {
      record("login-ending-without-reader-abort");
    }
  }
  for (const call of calls.filter((candidate) => candidate.settled === undefined)) {
    if (call.operation === "interrupt") record("interrupt-stalled-past-deadline", call);
    if (call.operation === "retry" && call.inCallback === true) record("callback-retry-stalled-behind-turn", call);
    if (call.operation === "cancel" && provider.pairs.waiting.has(`cancel@${call.subject}`)) record("login-command-stalled-past-deadline", call);
    const requested = [...provider.requests.values()].some((request) => request.owner === call);
    if (call.operation === "run" && (requested || !gated(context, call.host, call.subject))) record("run-stalled-past-request-deadline", call);
  }
}

/** After the final disposals: every materialized instance was disposed and no native call is still held. */
export function checkReleased({ provider, record }: CensusContext): void {
  if (provider.materializations.some((made) => !made.disposed)) record("instance-kept-after-disposal");
  if (provider.pairs.waiting.size > 0) record("native-call-outlived-disposal");
}
