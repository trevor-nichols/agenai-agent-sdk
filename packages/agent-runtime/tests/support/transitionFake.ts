// ------------------------------------------------------------------------------------------------
//                transitionFake.ts - Fake session configuration writes for transition conformance
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";

import {
  AGENT_PROTOCOL_VERSION,
  parseAgentCapabilities,
  parseAgentConfigurationRevisionId,
  parseAgentProviderConversationId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentConfigurationCatalog,
  type AgentProviderConversationId,
  type AgentSessionConfiguration,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

import { createAgentEventOutput, type AgentProviderDriver, type AgentProviderStartTurnInput } from "../../src/index.js";
import {
  createFakeAgentProvider,
  type AgentProviderConformanceScenario,
  type AgentProviderTransitionFixture,
} from "../../src/testing/index.js";
import { fakeDependentConfigurationCatalog } from "../../src/testing/fakeCatalogs.js";
import { singleLiveSession } from "../fixtures/singleLiveSession.js";

type Defect = "ignore_opening" | "never_switch" | "project_only" | "silent_carry" | "effort_only_carry" | "drop_value"
  | "misname_warning" | "superset_label" | "value_before_model";
type Write = Readonly<{ model: string; value?: string }> | Readonly<{ model?: never; value: string }>;
type NativeLogEntry = Readonly<{ conversationId: AgentProviderConversationId; write: Write }> | "prompt";

const MODEL_KEY = "model";
const EFFORT_KEY = "reasoning_effort";
const A = "fake-model-2";
const B = "fake-model";
const WARNING = "fake_effort_not_sent";
/** Listed for A, or only for a sibling model, so a label containing another option's label ("High") can be named. */
const EXTRA_HIGH = { optionId: "xhigh", label: "Extra High" } as const;
const SIBLING = "fake-model-3";
const LABELS: Readonly<Record<string, string>> = { high: "High", low: "Low", xhigh: EXTRA_HIGH.label };
const SESSION_ID = parseAgentSessionId("transition:session");
const MAIN_SESSION_ID = parseAgentSessionId("transition:main");
const UNRELATED_CONVERSATION = parseAgentProviderConversationId("fake-native:unrelated");

function turn(id: string, text: string): AgentProviderStartTurnInput {
  return { turnId: parseAgentTurnId(id), interactionMode: "default", parts: [{ type: "text", text }] };
}

function withSelection(configuration: Extract<AgentSessionConfiguration, { kind: "selected" }>, key: string, optionId: string) {
  return {
    ...configuration,
    selections: configuration.selections.map((entry) => entry.key !== key ? entry
      : { ...entry, value: { fieldKind: "single_select" as const, optionId } }),
  };
}

function withExtraHigh(catalog: AgentConfigurationCatalog, on: "a" | "sibling"): AgentConfigurationCatalog {
  const model = catalog.fields.find(({ key }) => key === MODEL_KEY);
  return { ...catalog, fields: catalog.fields.map((field) => {
    if (field.fieldKind !== "single_select") return field;
    if (field.key === MODEL_KEY && on === "sibling") {
      return { ...field, options: [...field.options, { optionId: SIBLING, label: "Fake model 3",
        dependentOptions: [{ fieldKey: EFFORT_KEY, options: [{ optionId: "high", label: "High" }, EXTRA_HIGH] }] }] };
    }
    if (field.key === MODEL_KEY) {
      return { ...field, options: field.options.map((option) => option.optionId !== A ? option : { ...option,
        dependentOptions: option.dependentOptions?.map((entry) => ({ ...entry, options: [...entry.options, EXTRA_HIGH] })) }) };
    }
    if (on === "sibling") return field;
    const listed = model?.fieldKind === "single_select" && model.currentValue === A;
    if (field.key !== EFFORT_KEY || !(listed || field.currentValue === EXTRA_HIGH.optionId)) return field;
    return { ...field, options: [...field.options.filter(({ optionId }) => optionId !== EXTRA_HIGH.optionId), EXTRA_HIGH] };
  }) };
}

export function createTransitionFake(timing: "selection" | "turn", defect?: Defect, { value = "high", warningName = "id",
  extraHighOn = "a", message }: Readonly<{ value?: "high" | "xhigh"; warningName?: "id" | "label"; extraHighOn?: "a" | "sibling";
    message?: string }> = {}) {
  const { capabilities } = createFakeAgentProvider();
  const fake = createFakeAgentProvider({
    dependentOptions: true,
    capabilities: parseAgentCapabilities({
      ...capabilities,
      sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
      turns: { ...capabilities.turns, interrupt: false, steer: { kind: "unsupported" } },
      requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
      operations: { kind: "unsupported" },
      collaboration: { kind: "unsupported" },
      generatedResources: { kind: "unsupported" },
    }),
  });
  const log: NativeLogEntry[] = ["prompt", "prompt"];
  const fixture: AgentProviderTransitionFixture = {
    modelKey: MODEL_KEY,
    dependentKey: EFFORT_KEY,
    a: { model: A, value },
    b: { model: B },
    settlement: timing === "selection" ? "completed" : "accepted",
    warningCode: WARNING,
    nativeTrace: {
      readPosition: () => log.length,
      readRecords: ({ conversationId }) => log.flatMap((entry, logPosition) => {
        if (entry === "prompt") return [];
        if (entry.conversationId === conversationId) return [{ sessionId: SESSION_ID, logPosition, ...entry.write }];
        if (entry.conversationId === UNRELATED_CONVERSATION) return [{ sessionId: MAIN_SESSION_ID, logPosition, ...entry.write }];
        return [];
      }),
    },
  };
  const driver: AgentProviderDriver = {
    ...fake.driver,
    async materialize(definition) {
      const instance = await fake.driver.materialize(definition);
      return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
        const session = await instance.adapter.createSession(input);
        if (input.sessionId !== SESSION_ID) return session;
        assert.ok(input.configuration.kind === "selected");

        // Injected bookkeeping for the listed selections and the fake's write decisions.
        let configuration = defect === "ignore_opening" ? withSelection(input.configuration, EFFORT_KEY, "low") : input.configuration;
        const opening = fakeDependentConfigurationCatalog(configuration);
        const model = opening.fields.find(({ key }) => key === MODEL_KEY);
        const effort = opening.fields.find(({ key }) => key === EFFORT_KEY);
        assert.ok(model?.fieldKind === "single_select" && effort?.fieldKind === "single_select");
        let revision = 1;
        let pending: Readonly<{ model: string; returning: boolean }> | undefined;
        const write = (setting: Write) => log.push({ conversationId: session.binding.conversationId, write: setting });
        const publishWrites = (target: string, returning: boolean) => {
          if (target === B && defect === "project_only") return;
          if (target === A && returning && defect === "value_before_model") {
            write({ value: effort.currentValue });
            write({ model: A });
            return;
          }
          if (target === B && defect === "silent_carry") {
            write({ model: B, value: effort.currentValue });
            return;
          }
          const sendEffort = target === A ? !(returning && defect === "drop_value") : defect === "effort_only_carry";
          if (sendEffort && timing === "selection" && target === A) {
            write({ model: target, value: effort.currentValue });
          } else {
            write({ model: target });
            if (sendEffort) write({ value: effort.currentValue });
          }
        };
        const warning = (turnId?: AgentTurnId) => createAgentEventOutput({
          protocolVersion: AGENT_PROTOCOL_VERSION, sessionId: SESSION_ID, ...(turnId === undefined ? {} : { turnId }),
          occurredAt: "2026-08-04T00:00:00.000Z", type: "runtime.warning",
          payload: {
            code: WARNING,
            message: message ?? `The model did not receive "${defect === "misname_warning" ? "xhigh"
              : defect === "superset_label" ? EXTRA_HIGH.label
                : warningName === "label" ? LABELS[effort.currentValue] : effort.currentValue}".`,
          },
        });
        const warns = (target: string) => target === B && defect !== "silent_carry";
        if (timing === "selection") publishWrites(model.currentValue, false);
        else pending = { model: model.currentValue, returning: false };
        return {
          ...session,
          configuration: {
            kind: "selectable",
            listConfiguration() {
              const catalog = withExtraHigh(fakeDependentConfigurationCatalog(configuration), extraHighOn);
              return { revision, fields: catalog.fields.map((field) => ({ ...field, revision, applicationTiming: "immediate" })) };
            },
            applyConfigurationSelection({ selection, onProviderExecutionStarted }) {
              assert.equal(selection.key, MODEL_KEY);
              assert.ok(selection.value.fieldKind === "single_select");
              const target = selection.value.optionId;
              onProviderExecutionStarted?.();
              if (defect === "never_switch") return { status: fixture.settlement };
              configuration = withSelection(configuration, MODEL_KEY, target);
              revision++;
              if (timing === "turn") {
                pending = { model: target, returning: target === A };
                return { status: "accepted" };
              }
              publishWrites(target, target === A);
              return { status: "completed", outputs: warns(target) ? [warning()] : [] };
            },
          },
          startTurn(input) {
            log.push("prompt");
            log.push({ conversationId: UNRELATED_CONVERSATION, write: { model: B, value } });
            const entered = pending;
            pending = undefined;
            if (entered !== undefined) publishWrites(entered.model, entered.returning);
            revision++;
            const execution = session.startTurn(input);
            if (entered === undefined || !warns(entered.model)) return execution;
            return { ...execution, outputs: (async function* () {
              for await (const output of execution.outputs) {
                if (output.kind === "event" && output.event.type === "turn.completed") yield warning(input.turnId);
                yield output;
              }
            })() };
          },
        };
      } } };
    },
  };
  const scenario: AgentProviderConformanceScenario = {
    driver: singleLiveSession(driver),
    definition: fake.definition,
    workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId("transition:revision") },
    configurationSelection: {
      key: MODEL_KEY, expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: "single_select", optionId: B },
    },
    createSessionId: MAIN_SESSION_ID,
    resumeSessionId: parseAgentSessionId("transition:resume"),
    abortedSessionId: parseAgentSessionId("transition:abort"),
    interruptionSessionId: parseAgentSessionId("transition:interrupt"),
    turn: turn("transition:main-turn", "Exercise the fake provider."),
    interruptionTurn: turn("transition:interruption-turn", "Hold for interruption."),
    resolutionFor() { throw new Error("Unexpected request."); },
    modelTransition: {
      fixture,
      sessionId: SESSION_ID,
      turns: [turn("transition:open", "Use the opening settings."), turn("transition:switch", "Use the second model."),
        turn("transition:return", "Use the first model again.")],
    },
  };
  return { scenario, snapshot: fake.snapshot };
}
