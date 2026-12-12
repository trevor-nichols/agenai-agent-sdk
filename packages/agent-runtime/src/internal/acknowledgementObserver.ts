// ------------------------------------------------------------------------------------------------
//                acknowledgementObserver.ts - Containment for asynchronous observer returns
// ------------------------------------------------------------------------------------------------

import type { AgentProviderKey } from "@agen-ai/agent-protocol";

const acknowledgementChannel = "agen-ai:agent-runtime:acknowledgement-observer";

export type ApplicationCallbackReporter = (field: "onBindingCreated" | "onProviderExecutionStarted" | "onOutput") => void;

/** Publishes an application callback's failure, with no reporter to receive it, as a content-free diagnostic. */
export function publishAgentApplicationCallbackDiagnostic(
  code: "async_acknowledgement_rejected" | "sync_acknowledgement_threw" | "runtime_completion_rejected",
  observer: Parameters<ApplicationCallbackReporter>[0],
  providerKey: AgentProviderKey,
): void {
  // Keep the runtime entrypoints independent of Node's built-ins.
  void import("node:diagnostics_channel").then(
    (diagnostics) => { diagnostics.channel(acknowledgementChannel).publish({ code, observer, providerKey }); },
    () => {},
  );
}

// The caller invokes the observer before passing its return value here.
// A synchronous throw still reaches the caller's ownership boundary.
export function containAsyncAcknowledgement(
  result: unknown,
  providerKey: AgentProviderKey,
  observer: "onBindingCreated" | "onProviderExecutionStarted",
): void {
  if (result === undefined) return;
  void new Promise((resolve) => { resolve(result); }).catch(() => {
    publishAgentApplicationCallbackDiagnostic("async_acknowledgement_rejected", observer, providerKey);
  });
}

export function reportAgentApplicationCallbackFailure(report: ApplicationCallbackReporter, field: Parameters<ApplicationCallbackReporter>[0]): void {
  try { void Promise.resolve(report(field)).catch(() => {}); }
  catch { /* A diagnostic cannot own the application callback. */ }
}

// Providers can report advisory callback failures without changing the
// validation result. Contract checks remain outside this boundary.
// Without a reporter the caller receives the observer's value, but a returned
// promise's rejection is the application's: published once, never handed on.
export function observeAgentAcknowledgement(
  invoke: () => unknown,
  providerKey: AgentProviderKey,
  field: "onBindingCreated" | "onProviderExecutionStarted",
  report?: ApplicationCallbackReporter,
): unknown {
  if (!report) {
    const result = invoke();
    if (result === null || (typeof result !== "object" && typeof result !== "function")) return result;
    let thenable = true;
    try { thenable = typeof (result as { then?: unknown }).then === "function"; } catch { /* A throwing `then` is adopted below. */ }
    if (!thenable) return result;
    return new Promise((resolve) => { resolve(result); }).catch(() => {
      publishAgentApplicationCallbackDiagnostic("async_acknowledgement_rejected", field, providerKey);
      return undefined;
    });
  }
  try { void Promise.resolve(invoke()).catch(() => reportAgentApplicationCallbackFailure(report, field)); }
  catch { reportAgentApplicationCallbackFailure(report, field); }
}

/**
 * The application's observer of an execution start a provider reported, once the native execution began. Its failure,
 * a throw or a rejection, is the application's and never reaches the provider: the reporter receives it, or without one
 * it is published on the diagnostics channel.
 */
export function observeAgentReportedExecutionStart(
  invoke: () => unknown,
  providerKey: AgentProviderKey,
  report?: ApplicationCallbackReporter,
): void {
  if (report) {
    observeAgentAcknowledgement(invoke, providerKey, "onProviderExecutionStarted", report);
    return;
  }
  let result: unknown;
  try { result = invoke(); }
  catch {
    publishAgentApplicationCallbackDiagnostic("sync_acknowledgement_threw", "onProviderExecutionStarted", providerKey);
    return;
  }
  containAsyncAcknowledgement(result, providerKey, "onProviderExecutionStarted");
}
