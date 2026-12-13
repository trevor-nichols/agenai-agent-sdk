// ------------------------------------------------------------------------------------------------
//                conformance.ts - Reusable provider SPI conformance runner - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from "node:util";

import {
  matchesAgentSessionBinding,
  parseAgentEnvironmentId,
  parseAgentRequestResolutionFor,
  parseAgentTurnId,
  safeParseAgentEvent,
  type AgentAuthenticationFlow,
  type AgentCollaborationSpawnInput,
  type AgentJsonObject,
  type AgentOutputSchema,
  type AgentStructuredOutputCapability,
  type AgentConfigurationSelectionInput,
  type AgentEnvironmentId,
  type AgentEnvironmentInvalidation,
  type AgentEvent,
  type AgentGeneratedResourceId,
  type AgentOperationInvocation,
  type AgentRequest,
  type AgentRequestResolution,
  type AgentSessionBinding,
  type AgentSessionBranchSource,
  type AgentSessionConfiguration,
  type AgentSessionId,
  type AgentTurnId,
  type AgentTurnInputContent,
} from "@agen-ai/agent-protocol";

import { isAgentOperationAbortError } from "../foundation.js";
import { AgentProviderContractError } from "../contractErrors.js";
import {
  checkHostCollaborationControls,
  checkReportedCollaborationNodes,
} from "./collaborationConformance.js";
import { checkCloseBesideTurn, observeNativeClose, type CloseBesideTurnObservation } from "./closeConformance.js";
import { AgentProviderConformanceError, requireCheck } from "./conformanceError.js";
import { findConfigurationDependentOptionsIssue } from "./dependentOptionsConformance.js";
import { checkModelTransition, type AgentProviderTransitionFixture } from "./transitionConformance.js";
import {
  checkInstanceAuthentication,
  checkInstanceReadsAfterAbort,
  readInstanceConfigurationForConformance,
  requireMatchingSessionCatalog,
} from "./instanceConformance.js";
import {
  createAgentProviderRegistry,
  AgentProviderRegistryError,
} from "../providerInstanceRegistry.js";
import type {
  AgentProviderDriver,
  AgentProviderInstanceDefinition,
} from "../providerDriver.js";
import type { AgentProviderOutput } from "../outputs.js";
import type { AgentApprovalPolicy } from "../approvalPolicy/types.js";
import type {
  AgentProviderOperationResult,
  AgentProviderStartTurnInput,
  AgentProviderSession,
  AgentProviderTurnExecution,
  AgentValidatedProviderAdapter,
} from "../sessions.js";

// ------------------------------------------------------------------------------------------------
//                Conformance Contracts
// ------------------------------------------------------------------------------------------------

type CompletedItemPayload = Extract<AgentEvent, { type: "item.completed" }>["payload"];
type CompletedItemFinalContent = NonNullable<CompletedItemPayload[Extract<"finalContent", keyof CompletedItemPayload>]>;

export interface AgentProviderConformanceScenario {
  readonly driver: AgentProviderDriver;
  readonly definition: AgentProviderInstanceDefinition;
  readonly workingDirectory: string;
  /** The primary session opens at an instance catalog's harness-default values under this revision when one is published. */
  readonly configuration: AgentSessionConfiguration;
  /** Declared login flows to start and cancel; each starts the harness's own login, so a scenario opts in. */
  readonly authenticationFlows?: readonly AgentAuthenticationFlow[];
  /** How long a sign-in read beside a held login may take before it fails `authentication_read_beside_login`; 10,000 ms by default. */
  readonly authenticationReadTimeoutMs?: number;
  /** When set, each instance read must settle within it once its signal aborts, before any disposal (`instance_read_abort`). */
  readonly instanceReadAbortTimeoutMs?: number;
  /**
   * When set, a session closed beside a held turn with an entered pull and turn operation must close natively within
   * `timeoutMs` (10,000 ms by default), and what was in flight must then settle within `cleanupTimeoutMs` (10,000 ms by
   * default), neither waiting for the turn iterator's `return()` (`close_beside_turn`); `turn` defaults to the scenario's.
   */
  readonly closeBesideTurn?: Readonly<{ sessionId: AgentSessionId; timeoutMs?: number; cleanupTimeoutMs?: number; turn?: AgentProviderStartTurnInput }>;
  /**
   * The monotonic clock, in milliseconds, that `instance_read_abort` and `close_beside_turn` judge their deadlines on;
   * `performance.now()` by default. Timers only bound how long those checks wait.
   */
  readonly clock?: () => number;
  /** Optional explicit policy for the primary create; other scenarios retain their own opening contracts. */
  readonly approvalPolicy?: AgentApprovalPolicy;
  readonly configurationSelection?: AgentConfigurationSelectionInput;
  readonly operationInvocation?: AgentOperationInvocation;
  readonly collaborationSpawn?: AgentCollaborationSpawnInput;
  readonly generatedResourceId?: AgentGeneratedResourceId;
  readonly environmentId?: AgentEnvironmentId;
  readonly createSessionId: AgentSessionId;
  readonly resumeSessionId: AgentSessionId;
  readonly branchSessionId?: AgentSessionId;
  readonly abortedSessionId: AgentSessionId;
  readonly interruptionSessionId: AgentSessionId;
  readonly turn: AgentProviderStartTurnInput;
  readonly interruptionTurn: AgentProviderStartTurnInput;
  readonly resolutionFor: (
    request: AgentRequest,
    context: Readonly<{ signal: AbortSignal }>,
  ) => AgentRequestResolution | undefined | Promise<AgentRequestResolution | undefined>;
  readonly branchSource?: (
    binding: AgentSessionBinding,
    turnId: AgentTurnId,
  ) => AgentSessionBranchSource;
  readonly steeringInput?: AgentTurnInputContent;
  readonly structuredOutput?: AgentStructuredOutputConformanceScenario;
  /** Checks a model switch's dependent-value writes in a session of its own (`model_transition`); see the fixture. */
  readonly modelTransition?: Readonly<{
    fixture: AgentProviderTransitionFixture;
    sessionId: AgentSessionId;
    turns: readonly [AgentProviderStartTurnInput, AgentProviderStartTurnInput, AgentProviderStartTurnInput];
  }>;
  /** Final values the primary turn publishes, in terminal item order. */
  readonly expectedFinalContent?: readonly CompletedItemFinalContent[];
}

export interface AgentStructuredOutputConformanceScenario {
  readonly sessionId: AgentSessionId;
  readonly plainSessionId: AgentSessionId;
  readonly schema: AgentOutputSchema;
  readonly alternateSchema: AgentOutputSchema;
  /** Turn scope uses schema then alternateSchema; session scope uses schema for both turns. */
  readonly turns: readonly [
    Readonly<{ turn: Omit<AgentProviderStartTurnInput, "output">; expectedValue: AgentJsonObject }>,
    Readonly<{ turn: Omit<AgentProviderStartTurnInput, "output">; expectedValue: AgentJsonObject }>,
  ];
  readonly plainTurn: Omit<AgentProviderStartTurnInput, "output">;
}

export interface AgentProviderConformanceReport {
  readonly providerKey: string;
  readonly checks: readonly string[];
  /** Present when `close_beside_turn` ran: the native operations in flight at its close (none means only the close's timing was checked). */
  readonly closeBesideTurn?: CloseBesideTurnObservation;
}

// ------------------------------------------------------------------------------------------------
//                Conformance Helpers
// ------------------------------------------------------------------------------------------------

async function checkEnvironmentWatch(input: {
  readonly iterator: AsyncIterator<AgentEnvironmentInvalidation>;
  readonly controller: AbortController;
  readonly environmentId: AgentEnvironmentId;
  readonly check: string;
}): Promise<void> {
  const pending = input.iterator.next();
  // An idle native watch is valid. Cancel the pending observation instead of
  // requiring a provider to fabricate a change for conformance.
  await Promise.resolve();
  input.controller.abort(new DOMException('Conformance watch complete.', 'AbortError'));
  try {
    const next = await pending;
    requireCheck(next.done || next.value.environmentId === input.environmentId,
      input.check, 'Environment watch returned a different identity.');
  } catch (error) {
    if (!isAgentOperationAbortError(error)) throw error;
  } finally {
    await input.iterator.return?.();
  }
}

interface StartedAgentProviderTurn {
  readonly session: AgentProviderSession;
  readonly execution: AgentProviderTurnExecution;
  readonly iterator: AsyncIterator<AgentProviderOutput>;
  readonly outputs: AgentProviderOutput[];
}

async function advanceToStartedTurn(
  session: AgentProviderSession,
  input: AgentProviderStartTurnInput,
): Promise<StartedAgentProviderTurn> {
  const execution = session.startTurn(input);
  const iterator = execution.outputs[Symbol.asyncIterator]();
  const outputs: AgentProviderOutput[] = [];
  try {
    for (;;) {
      const next = await iterator.next();
      requireCheck(
        !next.done,
        "turn_order",
        "Turn ended before emitting turn.started.",
      );
      outputs.push(next.value);
      if (
        next.value.kind === "event" &&
        next.value.event.type === "turn.started"
      ) {
        return { session, execution, iterator, outputs };
      }
    }
  } catch (error) {
    const closing = session.close({ reason: "contract_rejected" });
    const settled = await Promise.allSettled([closing, iterator.return?.()]);
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError([error, ...failures], "Conformance opening and cleanup failed.", { cause: error });
    throw error;
  }
}

async function collectRemainingOutputs(
  started: StartedAgentProviderTurn,
  resolutionFor?: AgentProviderConformanceScenario["resolutionFor"],
  beforeClose?: () => Promise<void>,
  closeOnSuccess = true,
): Promise<Readonly<{ outputs: readonly AgentProviderOutput[]; deliveredRequests: number }>> {
  const requests = new Map<AgentRequest["requestId"], AbortController>();
  const tasks: Promise<void>[] = [];
  let acceptingRequests = true;
  let deliveredRequests = 0;
  let failTask!: (error: unknown) => void;
  const taskFailure = new Promise<never>((_resolve, reject) => { failTask = reject; });
  const abortRequests = () => {
    for (const controller of requests.values()) {
      controller.abort(new DOMException("Conformance request is no longer answerable.", "AbortError"));
    }
  };
  const resolve = async (request: AgentRequest, signal: AbortSignal) => {
    if (!resolutionFor) return;
    let resolution: AgentRequestResolution | undefined;
    try {
      resolution = await resolutionFor(request, { signal });
    } catch (error) {
      if (signal.aborted && isAgentOperationAbortError(error)) return;
      throw error;
    }
    if (resolution === undefined || signal.aborted) return;
    const receipt = await started.execution.resolveRequest({
      resolution: parseAgentRequestResolutionFor(request, resolution),
    });
    requireCheck(receipt.status === "delivered", "request_resolution",
      "Matching request answer was not accepted by the provider handler.");
    deliveredRequests += 1;
  };
  const reader = (async () => {
    for (;;) {
      const next = await started.iterator.next();
      if (next.done || !acceptingRequests) return;
      started.outputs.push(next.value);
      if (next.value.kind !== "event") continue;
      const event = next.value.event;
      if (event.type === "request.opened" && resolutionFor) {
        const request = event.payload.request;
        const controller = new AbortController();
        requests.set(request.requestId, controller);
        const task = resolve(request, controller.signal);
        tasks.push(task);
        void task.catch((error: unknown) => { acceptingRequests = false; failTask(error); });
      } else if (event.type === "request.unavailable") {
        requests.get(event.payload.requestId)?.abort(
          new DOMException("The provider retired this conformance request.", "AbortError"),
        );
        requests.delete(event.payload.requestId);
      } else if (event.type === "turn.completed") {
        abortRequests();
      }
    }
  })();
  const checked = reader.then(async () => {
    if (acceptingRequests) await beforeClose?.();
  });
  const failures = new Set<unknown>();
  try {
    await Promise.race([checked, taskFailure]);
  } catch (error) {
    failures.add(error);
  }
  acceptingRequests = false;
  abortRequests();
  const closing = failures.size > 0 || closeOnSuccess
    ? started.session.close({ reason: failures.size > 0 ? "contract_rejected" : "idle" })
    : Promise.resolve();
  const [closed, read, inspected, returned] = await Promise.allSettled([closing, reader, checked, started.iterator.return?.()]);
  if (closed?.status === "rejected") failures.add(closed.reason);
  for (const result of [read, inspected]) {
    if (result?.status === "rejected" && !(failures.size > 0 && isAgentOperationAbortError(result.reason))) failures.add(result.reason);
  }
  if (returned?.status === "rejected") failures.add(returned.reason);
  const joined = await Promise.allSettled(tasks);
  for (const result of joined) {
    if (result.status === "rejected") failures.add(result.reason);
  }
  if (failures.size === 1) throw failures.values().next().value;
  if (failures.size > 1) throw new AggregateError(failures, "Conformance and owned cleanup failed.", { cause: failures.values().next().value });
  return { outputs: started.outputs, deliveredRequests };
}

function requireOperationStatus(
  result: AgentProviderOperationResult,
  statuses: readonly AgentProviderOperationResult["status"][],
  check: string,
  message: string,
): void {
  requireCheck(statuses.includes(result.status), check, message);
}

function semanticEvents(outputs: readonly AgentProviderOutput[]) {
  return outputs.flatMap((output) =>
    output.kind === "event" ? [output.event] : [],
  );
}

function hasStableTurnBoundary(events: readonly AgentEvent[]): boolean {
  const boundary = events.findLast((event) =>
    event.type === "turn.completed" || event.type === "turn.state_changed",
  );
  return boundary?.type === "turn.completed"
    || (boundary?.type === "turn.state_changed"
      && boundary.payload.state === "waiting_for_request");
}

async function requireStructuredRejection(operation: () => unknown, code: "structured_output_unsupported" | "structured_output_scope_mismatch") {
  let rejected = false;
  try { await operation(); } catch (error) {
    requireCheck(error instanceof AgentProviderContractError && error.code === code,
      "structured_output", "Structured output rejection did not preserve its admission classification.");
    rejected = true;
  }
  requireCheck(rejected, "structured_output", "Unsupported structured output was admitted.");
}

function structuredOutputRequest(scenario: AgentProviderConformanceScenario) {
  const schema: AgentOutputSchema = scenario.structuredOutput?.schema ?? {
    type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false,
  };
  return { kind: "json_schema" as const, schema };
}

/** Both rejections precede provider opening and turn admission, so the live session is not joined by another. */
async function checkUnsupportedStructuredOutput(input: {
  readonly adapter: AgentValidatedProviderAdapter;
  readonly session: AgentProviderSession;
  readonly scenario: AgentProviderConformanceScenario;
}): Promise<readonly string[]> {
  const { adapter, scenario } = input;
  const request = structuredOutputRequest(scenario);
  await requireStructuredRejection(async () => {
    const unexpected = await adapter.createSession({ sessionId: scenario.abortedSessionId,
      workingDirectory: scenario.workingDirectory, configuration: scenario.configuration,
      onBindingCreated() {}, output: request });
    await unexpected.close({ reason: "contract_rejected" });
  }, "structured_output_unsupported");
  await requireStructuredRejection(() => input.session.startTurn({ ...scenario.turn, output: request }), "structured_output_unsupported");
  return ["structured_output_unsupported"];
}

async function checkSupportedStructuredOutput(input: {
  readonly adapter: AgentValidatedProviderAdapter;
  readonly capability: Extract<AgentStructuredOutputCapability, { kind: "supported" }>;
  readonly scenario: AgentProviderConformanceScenario;
}): Promise<readonly string[]> {
  const { adapter, capability, scenario } = input;
  const request = structuredOutputRequest(scenario);
  const schema = request.schema;
  const fixture = scenario.structuredOutput;
  requireCheck(fixture !== undefined, "structured_output", "Supported structured output requires two schema/result fixtures and an ordinary turn.");
  let bound: AgentProviderSession | undefined;
  let plain: AgentProviderSession | undefined;
  let failure: Readonly<{ error: unknown }> | undefined;
  const open = (sessionId: AgentSessionId, bind: boolean) => adapter.createSession({ sessionId,
    workingDirectory: scenario.workingDirectory, configuration: scenario.configuration,
    onBindingCreated() {}, ...(bind ? { output: request } : {}) });
  try {
    bound = await open(fixture.sessionId, capability.scope === "session");
    for (const [index, turnFixture] of fixture.turns.entries()) {
      const selected = { kind: "json_schema" as const, schema: index === 0 ? schema : fixture.alternateSchema };
      if (capability.scope === "session") {
        await requireStructuredRejection(() => bound!.startTurn({ ...turnFixture.turn, output: selected }), "structured_output_scope_mismatch");
      }
      const started = await advanceToStartedTurn(bound, { ...turnFixture.turn, ...(capability.scope === "turn" ? { output: selected } : {}) });
      const observed = await collectRemainingOutputs(started, scenario.resolutionFor, undefined, false);
      const terminal = semanticEvents(observed.outputs).at(-1);
      requireCheck(terminal?.type === "turn.completed" && terminal.payload.outcome === "completed"
        && terminal.payload.structuredOutput.kind === "json"
        && isDeepStrictEqual(terminal.payload.structuredOutput.value, turnFixture.expectedValue),
      "structured_output", "Structured turn did not finish with the expected schema-valid native value.");
    }
    if (capability.scope === "session") {
      await bound.close({ reason: "idle" });
      plain = await open(fixture.plainSessionId, false);
    } else plain = bound;
    const started = await advanceToStartedTurn(plain, fixture.plainTurn);
    const observed = await collectRemainingOutputs(started, scenario.resolutionFor, undefined, false);
    const terminal = semanticEvents(observed.outputs).at(-1);
    requireCheck(terminal?.type === "turn.completed" && terminal.payload.outcome === "completed"
      && terminal.payload.structuredOutput.kind === "not_requested",
    "structured_output_lifetime", "An ordinary turn inherited a structured output binding.");
    return ["structured_output", "structured_output_lifetime"];
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const settled = await Promise.allSettled([bound?.close({ reason: "idle" }), plain === bound ? undefined : plain?.close({ reason: "idle" })]);
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failure ? [failure.error, ...failures] : failures,
      "Structured conformance cleanup failed.", failure ? { cause: failure.error } : undefined);
  }
}

async function checkInterruption(
  adapter: AgentValidatedProviderAdapter,
  scenario: AgentProviderConformanceScenario,
): Promise<void> {
  let interruptedBindingCount = 0;
  const interrupted = await adapter.createSession({
    sessionId: scenario.interruptionSessionId,
    workingDirectory: scenario.workingDirectory,
    configuration: scenario.configuration,
    onBindingCreated: () => {
      interruptedBindingCount += 1;
    },
  });
  let liveTurn: StartedAgentProviderTurn | null = null;
  let failure: Readonly<{ error: unknown }> | undefined;
  try {
    requireCheck(
      interruptedBindingCount === 1 &&
        interrupted.interruption.kind === "supported",
      "interruption",
      "Interruption capability did not open a conforming session handler.",
    );
    liveTurn = await advanceToStartedTurn(
      interrupted,
      scenario.interruptionTurn,
    );
    if (interrupted.interruption.kind !== "supported") {
      throw new AgentProviderConformanceError(
        "interruption",
        "Interruption capability has no handler.",
      );
    }
    const result = await interrupted.interruption.interruptTurn({
      turnId: scenario.interruptionTurn.turnId,
      reason: "user_requested",
    });
    requireOperationStatus(
      result,
      ["accepted", "completed", "canceled"],
      "interruption",
      "Live turn interruption did not succeed.",
    );
    const { outputs } = await collectRemainingOutputs(liveTurn);
    requireCheck(semanticEvents(outputs).some((event) => event.type === "turn.completed"),
      "interruption", "Interrupted turn did not produce native terminal output.");
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const settled = await Promise.allSettled([interrupted.close({ reason: "other" }), liveTurn?.iterator.return?.()]);
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failure ? [failure.error, ...failures] : failures,
      "Interruption conformance cleanup failed.", failure ? { cause: failure.error } : undefined);
  }
}

// ------------------------------------------------------------------------------------------------
//                Conformance Runner
// ------------------------------------------------------------------------------------------------

export async function runAgentProviderConformance(
  scenario: AgentProviderConformanceScenario,
): Promise<AgentProviderConformanceReport> {
  const checks: string[] = [];

  try {
    await createAgentProviderRegistry({
      drivers: [scenario.driver],
      definitions: [scenario.definition, scenario.definition],
    });
    requireCheck(
      false,
      "duplicate_instance",
      "Duplicate instance definitions were accepted.",
    );
  } catch (error) {
    requireCheck(
      error instanceof AgentProviderRegistryError &&
        error.code === "duplicate_instance",
      "duplicate_instance",
      "Duplicate instance definitions did not fail with the registry contract error.",
    );
    checks.push("duplicate_instance");
  }

  const clock = scenario.clock ?? (() => performance.now());
  const closeObserver = scenario.closeBesideTurn === undefined ? undefined : observeNativeClose(scenario.closeBesideTurn.sessionId, clock);
  let closeBesideTurn: CloseBesideTurnObservation | undefined;
  const registry = await createAgentProviderRegistry({
    drivers: [closeObserver?.driver(scenario.driver) ?? scenario.driver],
    definitions: [scenario.definition],
  });
  let disposed = false;
  let createdSession: AgentProviderSession | null = null;
  let failure: Readonly<{ error: unknown }> | undefined;
  try {
    const instance = registry.requireInstance(scenario.definition.instanceId);
    requireCheck(
      instance.instanceId === scenario.definition.instanceId,
      "instance_identity",
      "Materialized instance identity changed.",
    );
    requireCheck(
      instance.capabilities.providerKey === scenario.definition.providerKey,
      "capabilities",
      "Capabilities identify another provider.",
    );
    requireCheck(
      instance.capabilities.authentication.kind ===
        instance.adapter.authentication.kind,
      "authentication_capability",
      "Authentication capability does not match the adapter port.",
    );
    checks.push(
      "instance_identity",
      "capabilities",
      "authentication_capability",
    );

    const readiness = await registry.checkReadiness(
      scenario.definition.instanceId,
    );
    requireCheck(
      readiness.status === "ready",
      "readiness",
      "Provider is not ready.",
    );
    requireCheck(
      !instance.capabilities.versionReporting || readiness.version !== undefined,
      "version_reporting_capability",
      "Version-reporting capability did not return a runtime version.",
    );
    checks.push("readiness", "version_reporting_capability");
    checks.push(...await checkInstanceAuthentication(instance, scenario.authenticationFlows ?? [], scenario.authenticationReadTimeoutMs ?? 10_000));
    if (scenario.instanceReadAbortTimeoutMs !== undefined) {
      checks.push(...await checkInstanceReadsAfterAbort(instance, scenario.instanceReadAbortTimeoutMs, clock));
    }

    const quota = instance.accountQuota;
    const quotaAbort = new AbortController();
    quotaAbort.abort();
    const quotaOperations: Array<() => Promise<unknown>> = [];
    if (quota.kind === "query" || quota.kind === "query_and_observe") {
      quotaOperations.push(async () => quota.query({ signal: quotaAbort.signal }));
    }
    if (quota.kind === "observe" || quota.kind === "query_and_observe") {
      quotaOperations.push(async () => quota.observe({ signal: quotaAbort.signal })[Symbol.asyncIterator]().next());
    }
    for (const operation of quotaOperations) {
      let aborted = false;
      try {
        await operation();
      } catch (error) {
        aborted = isAgentOperationAbortError(error);
      }
      requireCheck(aborted, "account_quota", "Pre-aborted quota work must fail with AbortError.");
    }
    checks.push("account_quota");

    const environmentId = scenario.environmentId
      ?? parseAgentEnvironmentId("conformance-environment:instance");
    if (instance.capabilities.environment.instance.kind === "unsupported") {
      requireCheck(
        instance.environment.kind === "unsupported",
        "environment_instance",
        "Unsupported instance environment exposed a discovery port.",
      );
    } else {
      requireCheck(
        instance.environment.kind ===
          instance.capabilities.environment.instance.kind,
        "environment_instance",
        "Instance environment capability has no matching discovery port.",
      );
      const readSignal = new AbortController();
      let executionStarted = 0;
      const snapshot = await instance.environment.readEnvironment({
        signal: readSignal.signal,
        environmentId,
        workingDirectory: scenario.workingDirectory,
        configuration: scenario.configuration,
        onProviderExecutionStarted: () => {
          executionStarted += 1;
        },
      });
      requireCheck(
        snapshot.environmentId === environmentId && executionStarted === 1,
        "environment_instance",
        "Instance environment discovery did not echo its identity and start receipt.",
      );
      if (instance.environment.kind === "read_and_watch") {
        const iterator = instance.environment.watchEnvironment({
          signal: readSignal.signal,
          environmentId,
          workingDirectory: scenario.workingDirectory,
          configuration: scenario.configuration,
        })[Symbol.asyncIterator]();
        await checkEnvironmentWatch({ iterator, controller: readSignal, environmentId, check: 'environment_instance' });
      }
    }
    checks.push("environment_instance");

    const instanceConfiguration = await readInstanceConfigurationForConformance(instance, scenario.configuration);
    scenario = { ...scenario, configuration: instanceConfiguration.configuration };
    let createdBindingCount = 0;
    const created = await instance.adapter.createSession({
      sessionId: scenario.createSessionId,
      workingDirectory: scenario.workingDirectory,
      configuration: scenario.configuration,
      ...(scenario.approvalPolicy === undefined ? {} : { approvalPolicy: scenario.approvalPolicy }),
      onBindingCreated: () => {
        createdBindingCount += 1;
      },
    });
    createdSession = created;
    requireCheck(
      createdBindingCount === 1,
      "binding_callback",
      "Create session did not report exactly one binding.",
    );
    checks.push("create_session", "binding_callback");
    if (scenario.approvalPolicy !== undefined) {
      requireCheck(isDeepStrictEqual(created.approvalPolicy?.policy, scenario.approvalPolicy),
        "approval_policy", "Provider did not establish the selected approval policy.");
      checks.push("approval_policy");
    }

    if (instance.capabilities.environment.session.kind === "unsupported") {
      requireCheck(
        created.environment.kind === "unsupported",
        "environment_session",
        "Unsupported session environment exposed an observation port.",
      );
    } else {
      requireCheck(
        created.environment.kind ===
          instance.capabilities.environment.session.kind,
        "environment_session",
        "Session environment capability has no matching observation port.",
      );
      const readSignal = new AbortController();
      let executionStarted = 0;
      const snapshot = await created.environment.readEnvironment({
        signal: readSignal.signal,
        environmentId,
        onProviderExecutionStarted: () => {
          executionStarted += 1;
        },
      });
      requireCheck(
        snapshot.environmentId === environmentId && executionStarted === 1,
        "environment_session",
        "Session environment observation did not echo its identity and start receipt.",
      );
      if (created.environment.kind === "read_and_watch") {
        const iterator = created.environment.watchEnvironment({
          signal: readSignal.signal,
          environmentId,
        })[Symbol.asyncIterator]();
        await checkEnvironmentWatch({ iterator, controller: readSignal, environmentId, check: 'environment_session' });
      }
    }
    checks.push("environment_session");

    // Checks that open their own sessions run after the primary session closes, so an instance that admits
    // one live session can be qualified. The report keeps each check at its established position.
    const structuredOutput = instance.capabilities.turns.structuredOutput;
    const structuredChecksIndex = checks.length;
    if (structuredOutput.kind === "unsupported") {
      checks.push(...await checkUnsupportedStructuredOutput({ adapter: instance.adapter, session: created, scenario }));
    }

    const aborted = new AbortController();
    aborted.abort(new DOMException("Conformance abort.", "AbortError"));
    try {
      await instance.adapter.createSession({
        sessionId: scenario.abortedSessionId,
        workingDirectory: scenario.workingDirectory,
        configuration: scenario.configuration,
        signal: aborted.signal,
        onBindingCreated: () => undefined,
      });
      requireCheck(false, "abort", "Pre-aborted createSession was accepted.");
    } catch (error) {
      requireCheck(
        isAgentOperationAbortError(error),
        "abort",
        "Pre-aborted createSession did not fail with AbortError.",
      );
      checks.push("abort");
    }

    const turnChecksIndex = checks.length;

    if (!instance.capabilities.turns.interrupt) {
      requireCheck(
        created.interruption.kind === "unsupported",
        "interruption",
        "Unsupported interruption exposed a handler.",
      );
    }

    if (instance.capabilities.configuration.kind === "selectable") {
      requireCheck(
        created.configuration.kind === "selectable" &&
          scenario.configurationSelection !== undefined,
        "configuration",
        "Selectable configuration requires a handler and selection fixture.",
      );
      const catalog = await created.configuration.listConfiguration();
      const dependentOptionsIssue = findConfigurationDependentOptionsIssue(catalog);
      requireCheck(dependentOptionsIssue === undefined, "configuration", dependentOptionsIssue ?? "");
      requireCheck(
        catalog.fields.some(
          (field) => field.key === scenario.configurationSelection?.key,
        ),
        "configuration",
        "Configuration catalog did not offer the selected field.",
      );
      requireMatchingSessionCatalog(instanceConfiguration.catalog, catalog);
      let executionStarted = 0;
      const result = await created.configuration.applyConfigurationSelection({
        selection: scenario.configurationSelection,
        onProviderExecutionStarted: () => {
          executionStarted += 1;
        },
      });
      requireOperationStatus(
        result,
        ["completed"],
        "configuration",
        "Selectable configuration did not complete atomically.",
      );
      requireCheck(
        executionStarted === 1,
        "configuration",
        "Configuration selection did not report exactly one execution start.",
      );
    } else {
      requireCheck(
        created.configuration.kind === "managed",
        "configuration",
        "Managed configuration exposed a selection handler.",
      );
    }
    checks.push("configuration", ...instanceConfiguration.checks);

    if (instance.capabilities.operations.kind === "supported") {
      requireCheck(
        created.operations.kind === "supported"
          && scenario.operationInvocation !== undefined,
        "operations",
        "Supported operations require matching ports and an invocation fixture.",
      );
      const catalog = await created.operations.listOperations();
      requireCheck(
        catalog.operations.some(
          (operation) =>
            operation.operationId === scenario.operationInvocation?.operationId,
        ),
        "operations",
        "Operation catalog did not offer the invocation fixture.",
      );
      let executionStarted = 0;
      const result = await created.operations.invokeOperation({
        invocation: scenario.operationInvocation,
        observationTurnId: parseAgentTurnId(
          scenario.operationInvocation.invocationId,
        ),
        onProviderExecutionStarted: () => {
          executionStarted += 1;
        },
      });
      requireCheck(
        result.status === "completed" && executionStarted === 1,
        "operations",
        "Operation invocation did not complete with one execution-start receipt.",
      );
    } else {
      requireCheck(
        created.operations.kind === "unsupported",
        "operations",
        "Unsupported operations exposed callable ports.",
      );
    }
    checks.push("operations");

    if (instance.capabilities.managedContent.kind === "supported") {
      requireCheck(
        created.managedContent.kind === "supported",
        "managed_content",
        "Supported managed content has no inventory port.",
      );
      await created.managedContent.listManagedContent();
    } else {
      requireCheck(
        created.managedContent.kind === "unsupported",
        "managed_content",
        "Unsupported managed content exposed an inventory port.",
      );
    }
    checks.push("managed_content");

    const hostCollaborationNodes = await checkHostCollaborationControls({
      capability: instance.capabilities.collaboration,
      session: created,
      spawn: scenario.collaborationSpawn,
      steeringInput: scenario.steeringInput,
    });
    checks.push("collaboration");

    const turnChecks: string[] = [];
    const startedTurn = await advanceToStartedTurn(created, scenario.turn);
    let turnResult: Awaited<ReturnType<typeof collectRemainingOutputs>>;
    try {
      if (instance.capabilities.turns.steer.kind === "supported") {
        requireCheck(
          created.steering.kind === "supported",
          "steering",
          "Steering capability has no handler.",
        );
        const result = await created.steering.steerTurn({
          turnId: scenario.turn.turnId,
          ...(scenario.steeringInput ?? {
            parts: [
              { type: "text", text: "Additional conformance input." },
            ],
          }),
        });
        requireCheck(
          result.status === "delivered",
          "steering",
          "Steering did not deliver to the live turn.",
        );
      } else {
        requireCheck(
          created.steering.kind === "unsupported",
          "steering",
          "Unsupported steering exposed a handler.",
        );
      }
      turnResult = await collectRemainingOutputs(startedTurn, scenario.resolutionFor, async () => {
        await checkReportedCollaborationNodes({
          capability: instance.capabilities.collaboration,
          session: created,
          outputs: startedTurn.outputs,
          hostExercisedNodes: hostCollaborationNodes,
        });
        if (instance.capabilities.generatedResources.kind === "supported") {
          requireCheck(
            created.generatedResources.kind === "supported"
              && scenario.generatedResourceId !== undefined,
            "generated_resources",
            "Supported generated resources require an access port and fixture.",
          );
          const resource = await created.generatedResources.getGeneratedResource({
            resourceId: scenario.generatedResourceId,
          });
          requireCheck(
            resource.descriptor.resourceId === scenario.generatedResourceId,
            "generated_resources",
            "Generated resource access returned another resource.",
          );
        } else {
          requireCheck(
            created.generatedResources.kind === "unsupported",
            "generated_resources",
            "Unsupported generated resources exposed an access port.",
          );
        }
        checks.push("generated_resources");
      });
    } catch (error) {
      const closing = created.close({ reason: "contract_rejected" });
      const settled = await Promise.allSettled([closing, startedTurn.iterator.return?.()]);
      const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length > 0) throw new AggregateError([error, ...failures], "Conformance turn and cleanup failed.", { cause: error });
      throw error;
    }
    const events = semanticEvents(turnResult.outputs);
    requireCheck(
      events[0]?.type === "turn.started",
      "turn_order",
      "Turn did not start first.",
    );
    requireCheck(
      hasStableTurnBoundary(events),
      "turn_order",
      "Turn did not terminate or enter a waiting state.",
    );
    turnChecks.push("turn_order");

    const finalItems = events.filter((event) => "finalContent" in event.payload);
    if (scenario.expectedFinalContent !== undefined || finalItems.length > 0) {
      requireCheck(
        finalItems.every((event) => event.type === "item.completed" && safeParseAgentEvent(event).success),
        "item_final_content",
        "Final content must use bounded, ordered chunks on a terminal item.",
      );
      const actual = finalItems.flatMap((event) => event.type === "item.completed" && "finalContent" in event.payload && event.payload.finalContent
        ? [event.payload.finalContent] : []);
      if (scenario.expectedFinalContent !== undefined) {
        requireCheck(isDeepStrictEqual(actual, scenario.expectedFinalContent), "item_final_content",
          "The turn did not publish its expected final content.");
      }
      turnChecks.push("item_final_content");
    }

    if (turnResult.deliveredRequests > 0) turnChecks.push("request_resolution");
    if (events.some((event) => event.type === "request.unavailable")) turnChecks.push("request_unavailability");

    turnChecks.push("steering");

    checks.splice(turnChecksIndex, 0, ...turnChecks);

    await created.close({ reason: "idle" });
    await created.close({ reason: "idle" });
    checks.push("idempotent_session_close");

    if (scenario.modelTransition !== undefined && instance.capabilities.configuration.kind === "selectable") {
      await checkModelTransition(instance.adapter, scenario, scenario.modelTransition, async (session, turn) => {
        const started = await advanceToStartedTurn(session, turn);
        return (await collectRemainingOutputs(started, scenario.resolutionFor, undefined, false)).outputs;
      });
      checks.push("model_transition");
    }

    const structuredChecks = structuredOutput.kind === "supported"
      ? await checkSupportedStructuredOutput({ adapter: instance.adapter, capability: structuredOutput, scenario })
      : [];
    if (instance.capabilities.turns.interrupt) await checkInterruption(instance.adapter, scenario);
    checks.splice(turnChecksIndex + turnChecks.length, 0, "interruption");
    if (scenario.closeBesideTurn !== undefined && closeObserver !== undefined) {
      const { sessionId, timeoutMs = 10_000, cleanupTimeoutMs = 10_000, turn = scenario.turn } = scenario.closeBesideTurn;
      closeBesideTurn = await checkCloseBesideTurn(instance.adapter, closeObserver, { sessionId, timeoutMs, cleanupTimeoutMs, turn, clock,
        resolutionFor: async (request) => scenario.resolutionFor(request, { signal: new AbortController().signal }),
        workingDirectory: scenario.workingDirectory, configuration: scenario.configuration });
      checks.push("close_beside_turn");
    }
    checks.splice(structuredChecksIndex, 0, ...structuredChecks);

    if (instance.capabilities.sessions.resume) {
      requireCheck(
        instance.adapter.resumption.kind === "supported",
        "resume_session",
        "Resume capability has no adapter port.",
      );
      const resumed = await instance.adapter.resumption.resumeSession({
        sessionId: scenario.resumeSessionId,
        workingDirectory: scenario.workingDirectory,
        configuration: scenario.configuration,
        binding: created.binding,
      });
      requireCheck(
        matchesAgentSessionBinding(resumed.binding, created.binding),
        "resume_session",
        "Resume changed the provider binding.",
      );
      await resumed.close({ reason: "idle" });
    } else {
      requireCheck(
        instance.adapter.resumption.kind === "unsupported",
        "resume_session",
        "Unsupported resume exposed an adapter port.",
      );
    }
    checks.push("resume_session");

    if (instance.capabilities.sessions.branch.kind === "through_turn") {
      requireCheck(
        instance.adapter.branching.kind === "through_turn" &&
          scenario.branchSessionId !== undefined &&
          scenario.branchSource !== undefined,
        "branch_session",
        "Branch capability requires a handler and branch fixtures.",
      );
      let branchBindingCount = 0;
      const branched = await instance.adapter.branching.branchSession({
        sessionId: scenario.branchSessionId,
        workingDirectory: scenario.workingDirectory,
        configuration: scenario.configuration,
        source: scenario.branchSource(created.binding, scenario.turn.turnId),
        onBindingCreated: () => {
          branchBindingCount += 1;
        },
      });
      requireCheck(
        branchBindingCount === 1 &&
          !matchesAgentSessionBinding(branched.binding, created.binding),
        "branch_session",
        "Branch did not report exactly one new provider binding.",
      );
      await branched.close({ reason: "idle" });
    } else {
      requireCheck(
        instance.adapter.branching.kind === "unsupported",
        "branch_session",
        "Unsupported branch exposed an adapter port.",
      );
    }
    checks.push("branch_session");

    await registry.dispose();
    await registry.dispose();
    disposed = true;
    requireCheck(
      registry.listInstances().length === 0,
      "disposal",
      "Disposed registry retained instances.",
    );
    checks.push("idempotent_disposal");

    return Object.freeze({
      providerKey: scenario.definition.providerKey,
      checks: Object.freeze(checks),
      ...(closeBesideTurn === undefined ? {} : { closeBesideTurn }),
    });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await createdSession?.close({ reason: "contract_rejected" });
      if (!disposed) await registry.dispose();
    } catch (error) {
      if (failure) throw new AggregateError([failure.error, error], "Conformance and final cleanup failed.", { cause: failure.error });
      throw error;
    }
  }
}
