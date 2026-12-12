// ------------------------------------------------------------------------------------------------
//                instanceConformance.ts - Instance configuration and authentication conformance - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type {
  AgentAuthenticationFlow,
  AgentConfigurationCatalog,
  AgentConfigurationField,
  AgentConfigurationValue,
  AgentSessionConfiguration,
} from "@agen-ai/agent-protocol";

import { AGENT_AUTHENTICATION_STATE_STATUSES } from "../authentication/types.js";
import {
  isAgentAuthenticationInteractionForFlow,
  resolveAgentAuthenticationInteraction,
} from "../authentication/validation.js";
import { AgentProviderContractError } from "../contractErrors.js";
import { isAgentOperationInputCapabilityWithin } from "../instancePorts.js";
import type { ValidatedMaterializedAgentProviderInstance } from "../providerDriver.js";
import { requireCheck } from "./conformanceError.js";
import { findConfigurationDependentOptionsIssue } from "./dependentOptionsConformance.js";

// ------------------------------------------------------------------------------------------------
//                Instance Configuration
// ------------------------------------------------------------------------------------------------

function currentValue(field: AgentConfigurationField): AgentConfigurationValue {
  switch (field.fieldKind) {
    case "single_select":
      return { fieldKind: "single_select", optionId: field.currentValue };
    case "boolean":
      return { fieldKind: "boolean", value: field.currentValue };
    case "bounded_integer":
      return { fieldKind: "bounded_integer", value: field.currentValue };
    case "bounded_text":
      return { fieldKind: "bounded_text", value: field.currentValue };
  }
}

function currentValueOffered(field: AgentConfigurationField): boolean {
  switch (field.fieldKind) {
    case "single_select":
      return field.options.some((option) => option.optionId === field.currentValue);
    case "bounded_integer":
      return field.currentValue >= field.minimum && field.currentValue <= field.maximum;
    case "bounded_text":
      return field.currentValue.length <= field.maxLength;
    case "boolean":
      return true;
  }
}

export interface InstanceConfigurationConformance {
  readonly catalog?: AgentConfigurationCatalog;
  readonly configuration: AgentSessionConfiguration;
  readonly checks: readonly string[];
}

/** A published catalog opens the primary session at its harness-default values under the scenario's revision. */
export async function readInstanceConfigurationForConformance(
  instance: ValidatedMaterializedAgentProviderInstance,
  configuration: AgentSessionConfiguration,
): Promise<InstanceConfigurationConformance> {
  const port = instance.configuration;
  if (port === undefined) return { configuration, checks: [] };
  const catalog = await port.listConfiguration();
  requireCheck(catalog.fields.every(currentValueOffered), "instance_configuration",
    "Instance configuration current values must be offered values.");
  const dependentOptionsIssue = findConfigurationDependentOptionsIssue(catalog);
  requireCheck(dependentOptionsIssue === undefined, "instance_configuration", dependentOptionsIssue ?? "");
  const checks = ["instance_configuration"];
  if (port.readInputCapability !== undefined) {
    const declared = instance.capabilities.input;
    const narrowed = await port.readInputCapability({ declared });
    requireCheck(isAgentOperationInputCapabilityWithin(narrowed, declared), "instance_input_capability",
      "Instance input capability is wider than the declared capability.");
    checks.push("instance_input_capability");
  }
  return {
    catalog,
    checks,
    configuration: {
      kind: "selected",
      revision: configuration.revision,
      catalogRevision: catalog.revision,
      selections: catalog.fields.map((field) => ({ key: field.key, fieldRevision: field.revision, value: currentValue(field) })),
    },
  };
}

export function requireMatchingSessionCatalog(
  instanceCatalog: AgentConfigurationCatalog | undefined,
  sessionCatalog: AgentConfigurationCatalog,
): void {
  if (instanceCatalog === undefined) return;
  const keys = (catalog: AgentConfigurationCatalog) => catalog.fields.map((field) => field.key).join("\n");
  requireCheck(keys(instanceCatalog) === keys(sessionCatalog), "instance_configuration",
    "Instance and session configuration catalogs offer different fields.");
}

// ------------------------------------------------------------------------------------------------
//                Instance Authentication
// ------------------------------------------------------------------------------------------------

type StateRead = NonNullable<ValidatedMaterializedAgentProviderInstance["authenticationState"]>["read"];

/** An instance's sign-in read settles while a login iterator is held at an output it yielded, before it is pulled again. */
async function readBesideLogin(read: StateRead, flow: AgentAuthenticationFlow, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let settled = true;
  try {
    await read({ signal: controller.signal });
  } catch {
    settled = false;
  } finally {
    clearTimeout(timer);
  }
  requireCheck(settled, "authentication_read_beside_login", `The sign-in read waited on the held ${flow} login iterator.`);
}

/**
 * Starts the flow, reads beside the iterator held at its prompt, cancels, and accepts `canceled` or `completed` as the
 * definitive cancel. The attempt's signal is aborted in the tick the cancel is dispatched, as a host does, and the
 * iterator is drained beside the cancel, so a cancel that finishes only once its login's cleanup ran on that abort still
 * settles. The login may report one terminal progress, read beside it while held: `canceled`, or `completed` when its
 * sign-in won the race and the cancel's receipt agrees (`completed`); output after it is drained and ignored, as a host
 * reads a login past its terminal output. Reports whether a read beside the held iterator ran.
 */
async function checkFlow(
  authentication: Extract<ValidatedMaterializedAgentProviderInstance["adapter"]["authentication"], { kind: "supported" }>,
  flow: AgentAuthenticationFlow,
  read: Readonly<{ read: StateRead; timeoutMs: number }> | undefined,
): Promise<boolean> {
  const attemptId = `conformance-authentication:${flow}`;
  const controller = new AbortController();
  const iterator = authentication.start({ attemptId, flow, signal: controller.signal })[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      requireCheck(!next.done, "authentication_flow", `The ${flow} login ended before awaiting the user.`);
      if (next.value.kind !== "authentication") continue;
      const interaction = resolveAgentAuthenticationInteraction(flow, next.value.progress);
      requireCheck(next.value.progress.status === "awaiting_user" && interaction !== undefined
        && isAgentAuthenticationInteractionForFlow(flow, interaction), "authentication_flow",
      `The ${flow} login did not first await the user with a ${flow} interaction.`);
      break;
    }
    if (read !== undefined) await readBesideLogin(read.read, flow, read.timeoutMs);
    const canceling = authentication.cancel({ attemptId, reason: "user_requested" });
    controller.abort();
    const draining = (async (): Promise<"canceled" | "completed" | undefined> => {
      let terminal: "canceled" | "completed" | undefined;
      for (;;) {
        let next: Awaited<ReturnType<typeof iterator.next>>;
        try {
          next = await iterator.next();
        } catch {
          return terminal;
        }
        if (next.done) return terminal;
        if (terminal !== undefined || next.value.kind !== "authentication") continue;
        const { status } = next.value.progress;
        requireCheck(status === "canceled" || status === "completed", "authentication_flow",
          `The ${flow} login reported progress other than one cancel or completion after it was canceled.`);
        terminal = status;
        if (read !== undefined) await readBesideLogin(read.read, flow, read.timeoutMs);
      }
    })();
    const [canceled, terminal] = await Promise.all([canceling, draining]);
    requireCheck(canceled.status === "canceled" || canceled.status === "completed", "authentication_flow",
      `The ${flow} login cancel did not end the attempt definitively.`);
    requireCheck(terminal !== "completed" || canceled.status === "completed", "authentication_flow",
      `The ${flow} login reported a completed sign-in beside a cancel whose receipt says it canceled the attempt.`);
    return read !== undefined;
  } finally {
    controller.abort();
    await iterator.return?.().catch(() => undefined);
  }
}

/** Login flows run only when the scenario names them, because each one starts the harness's own login. */
export async function checkInstanceAuthentication(
  instance: ValidatedMaterializedAgentProviderInstance,
  flows: readonly AgentAuthenticationFlow[],
  readTimeoutMs: number,
): Promise<readonly string[]> {
  const checks: string[] = [];
  if (instance.authenticationState !== undefined) {
    const state = await instance.authenticationState.read();
    requireCheck(AGENT_AUTHENTICATION_STATE_STATUSES.includes(state.status), "authentication_state",
      "Instance authentication state did not parse.");
    checks.push("authentication_state");
  }
  const authentication = instance.adapter.authentication;
  if (flows.length > 0) {
    requireCheck(authentication.kind === "supported"
      && instance.capabilities.authentication.kind === "supported"
      && flows.every((flow) => instance.capabilities.authentication.kind === "supported"
        && instance.capabilities.authentication.flows.includes(flow)),
    "authentication_flow", "Conformance login flows must be declared by the provider.");
    const state = instance.authenticationState;
    const read = state === undefined ? undefined : { read: (input?: Parameters<StateRead>[0]) => state.read(input), timeoutMs: readTimeoutMs };
    let readRan = false;
    if (authentication.kind === "supported") {
      for (const flow of flows) readRan = await checkFlow(authentication, flow, read) || readRan;
    }
    checks.push("authentication_flow");
    if (readRan) checks.push("authentication_read_beside_login");
  }
  if (authentication.kind === "supported" && authentication.respond !== undefined) {
    let refused = false;
    try {
      await authentication.respond({ attemptId: "conformance-authentication:unknown", input: { kind: "terminal", data: "" } });
    } catch (error) {
      refused = error instanceof AgentProviderContractError;
    }
    requireCheck(refused, "authentication_respond", "Login input for an unknown attempt was not refused.");
    checks.push("authentication_respond");
  }
  return checks;
}

// ------------------------------------------------------------------------------------------------
//                Instance Reads After Abort
// ------------------------------------------------------------------------------------------------

/** How long past a deadline a check keeps waiting before it stops: timers only bound waits, timestamps decide. */
const WAIT_GRACE_MS = 1_000;

/**
 * Starts a read, aborts its signal once the read has entered, and reports whether the provider's own read settled, on
 * `clock`, within `timeoutMs` of the moment just before the abort was dispatched: synchronous abort listeners count against
 * the budget, and a read that settled earlier counts as settled. A timer only bounds how long the check waits.
 */
async function settlesAfterAbort(start: (signal: AbortSignal, settled: () => void) => Promise<unknown>, timeoutMs: number,
  clock: () => number): Promise<boolean> {
  const controller = new AbortController();
  const settled = Promise.withResolvers<number>();
  start(controller.signal, () => settled.resolve(clock())).catch(() => undefined);
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  const dispatchedAt = clock();
  controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs + WAIT_GRACE_MS); });
  try {
    const settledAt = await Promise.race([settled.promise, deadline]);
    return settledAt !== undefined && settledAt - dispatchedAt <= timeoutMs;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Each instance read whose signal aborts settles once its own cleanup finishes, the provider's own read included, before
 * and independently of the instance's disposal: a host disposes an instance only once every read on it has settled.
 */
export async function checkInstanceReadsAfterAbort(
  instance: ValidatedMaterializedAgentProviderInstance,
  timeoutMs: number,
  clock: () => number = () => performance.now(),
): Promise<readonly string[]> {
  const reads: [string, (signal: AbortSignal, settled: () => void) => Promise<unknown>][] = [
    ["readiness", async (signal, settled) => {
      try {
        await instance.checkReadiness({ signal });
      } finally {
        settled();
      }
    }],
  ];
  const { configuration, authenticationState } = instance;
  if (configuration !== undefined) reads.push(["configuration", async (signal, settled) => configuration.listConfiguration({ signal, onProviderSettled: settled })]);
  if (authenticationState !== undefined) reads.push(["sign-in state", async (signal, settled) => authenticationState.read({ signal, onProviderSettled: settled })]);
  for (const [name, start] of reads) {
    requireCheck(await settlesAfterAbort(start, timeoutMs, clock), "instance_read_abort", `The instance's ${name} read did not settle after its signal aborted.`);
  }
  return ["instance_read_abort"];
}
