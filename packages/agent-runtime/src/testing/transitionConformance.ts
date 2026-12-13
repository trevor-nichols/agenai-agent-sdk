// ------------------------------------------------------------------------------------------------
//                transitionConformance.ts - Model-switch write coverage - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type {
  AgentConfigurationCatalog,
  AgentConfigurationOptionDescriptor,
  AgentSessionBinding,
  AgentSessionConfiguration,
  AgentSessionId,
} from "@agen-ai/agent-protocol";

import type { MaybePromise } from "../foundation.js";
import type { AgentProviderOutput } from "../outputs.js";
import type {
  AgentProviderSession,
  AgentProviderStartTurnInput,
  AgentValidatedProviderAdapter,
} from "../sessions.js";
import type { AgentProviderConformanceScenario } from "./conformance.js";
import { requireCheck } from "./conformanceError.js";

/**
 * A model switch across which a provider leaves out a dependent value the new model lacks. The scenario opens a session
 * on `a.model` with `a.value`, selects `b.model` alone, then selects `a.model` alone, running a turn after each step. Its
 * opening takes `modelKey`'s and `dependentKey`'s revisions from the instance catalog when the provider publishes one;
 * otherwise the scenario's `configuration` must select both, and only their values are replaced. The transition needs a
 * session ID and three turn IDs no other scenario uses.
 */
export interface AgentProviderTransitionFixture {
  readonly modelKey: string;
  readonly dependentKey: string;
  readonly a: Readonly<{ model: string; value: string }>;
  readonly b: Readonly<{ model: string }>;
  readonly settlement: "completed" | "accepted";
  readonly warningCode: string;
  /** Choose a pair whose return to A requires an observable write of its dependent value. */
  readonly nativeTrace?: Readonly<{
    /** The next raw log position, shared by all readers and available before the session opens. */
    readPosition: () => MaybePromise<number>;
    /**
     * Maps the native binding to the application session ID and returns writes in raw log order, positioned in the
     * unfiltered log's coordinates. A record without a model applies to the last model that session wrote.
     */
    readRecords: (binding: AgentSessionBinding) => MaybePromise<readonly (Readonly<{
      sessionId: AgentSessionId;
      logPosition: number;
    }> & (Readonly<{ model: string; value?: string }> | Readonly<{ model?: never; value: string }>))[]>;
  }>;
}

type Transition = NonNullable<AgentProviderConformanceScenario["modelTransition"]>;

function requireStep(condition: unknown, step: number, message: string): asserts condition {
  requireCheck(condition, "model_transition", `Step ${step}: ${message}`);
}

function openingConfiguration(configuration: AgentSessionConfiguration, fixture: AgentProviderTransitionFixture): AgentSessionConfiguration {
  const { modelKey, dependentKey, a } = fixture;
  requireStep(configuration.kind === "selected" && configuration.selections.some(({ key }) => key === modelKey)
    && configuration.selections.some(({ key }) => key === dependentKey), 1,
    `Opening configuration must supply revisions for "${modelKey}" and "${dependentKey}".`);
  const values = new Map([[modelKey, a.model], [dependentKey, a.value]]);
  return {
    ...configuration,
    selections: configuration.selections.map((selection) => {
      const optionId = values.get(selection.key);
      return optionId === undefined ? selection : { ...selection, value: { fieldKind: "single_select", optionId } };
    }),
  };
}

function selectField(catalog: AgentConfigurationCatalog, key: string, step: number) {
  const field = catalog.fields.find((entry) => entry.key === key);
  requireStep(field?.fieldKind === "single_select", step, `Configuration did not list the single-select field "${key}".`);
  return field;
}

/** Every option any model, or the flat field, publishes for the dependent field: the names a warning could mean. */
function dependentVocabulary(catalogs: readonly AgentConfigurationCatalog[], fixture: AgentProviderTransitionFixture) {
  return catalogs.flatMap((catalog) => catalog.fields.flatMap((field) => {
    if (field.fieldKind !== "single_select") return [];
    if (field.key === fixture.dependentKey) return field.options;
    if (field.key !== fixture.modelKey) return [];
    return field.options.flatMap(({ dependentOptions }) =>
      dependentOptions?.find(({ fieldKey }) => fieldKey === fixture.dependentKey)?.options ?? []);
  }));
}

function dependentMenu(catalog: AgentConfigurationCatalog, fixture: AgentProviderTransitionFixture, model: string, step: number) {
  const option = selectField(catalog, fixture.modelKey, step).options.find(({ optionId }) => optionId === model);
  const menu = option?.dependentOptions?.find(({ fieldKey }) => fieldKey === fixture.dependentKey);
  requireStep(menu !== undefined, step, `Model "${model}" did not list a menu for "${fixture.dependentKey}".`);
  return menu.options;
}

async function observeWrites(trace: NonNullable<AgentProviderTransitionFixture["nativeTrace"]>, sessionId: AgentSessionId) {
  let start = await trace.readPosition();
  let model: string | undefined;
  return async (binding: AgentSessionBinding, step: number) => {
    const end = await trace.readPosition();
    requireStep(end >= start, step, "Native trace position moved backwards.");
    const records = await trace.readRecords(binding);
    const writes = records.filter((record) => record.sessionId === sessionId && record.logPosition >= start && record.logPosition < end)
      .map((record) => {
        model = record.model ?? model;
        return { ...record, effectiveModel: model };
      });
    start = end;
    return writes;
  };
}

/** The options a message names; a name inside a longer named option ("High" in "Extra High") names only the longer. */
function namedOptions(message: string, options: readonly AgentConfigurationOptionDescriptor[]): ReadonlySet<string> {
  const mentions: { start: number; end: number; optionId: string }[] = [];
  for (const option of options) {
    for (const name of new Set([option.optionId, option.label])) {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      for (const match of message.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_-])${literal}(?![\\p{L}\\p{N}_-])`, "giu"))) {
        mentions.push({ start: match.index, end: match.index + match[0].length, optionId: option.optionId });
      }
    }
  }
  return new Set(mentions.filter((mention) => !mentions.some((other) => other.end - other.start > mention.end - mention.start
    && other.start <= mention.start && other.end >= mention.end)).map(({ optionId }) => optionId));
}

export async function checkModelTransition(
  adapter: AgentValidatedProviderAdapter,
  scenario: AgentProviderConformanceScenario,
  transition: Transition,
  runTurn: (session: AgentProviderSession, input: AgentProviderStartTurnInput) => Promise<readonly AgentProviderOutput[]>,
): Promise<void> {
  const { fixture, sessionId, turns } = transition;
  const { modelKey, dependentKey, a, b, settlement, warningCode, nativeTrace } = fixture;
  requireStep(modelKey !== dependentKey && a.model !== b.model, 1, "The fixture requires distinct fields and models.");
  requireStep(![
    scenario.createSessionId, scenario.resumeSessionId, scenario.branchSessionId, scenario.abortedSessionId,
    scenario.interruptionSessionId, scenario.closeBesideTurn?.sessionId,
    scenario.structuredOutput?.sessionId, scenario.structuredOutput?.plainSessionId,
  ].includes(sessionId), 1, "The transition requires its own session ID.");
  const turnIds = turns.map(({ turnId }) => turnId);
  const otherTurns = [scenario.turn, scenario.interruptionTurn, scenario.closeBesideTurn?.turn,
    scenario.structuredOutput?.plainTurn, ...(scenario.structuredOutput?.turns.map(({ turn }) => turn) ?? [])];
  requireStep(new Set(turnIds).size === turns.length
    && !otherTurns.some((turn) => turn !== undefined && turnIds.includes(turn.turnId)), 1,
    "The transition requires three distinct turn IDs of its own.");

  const configuration = openingConfiguration(scenario.configuration, fixture);
  const readWrites = nativeTrace && await observeWrites(nativeTrace, sessionId);
  const session = await adapter.createSession({ sessionId, workingDirectory: scenario.workingDirectory, configuration, onBindingCreated() {} });
  let failure: Readonly<{ error: unknown }> | undefined;
  try {
    const control = session.configuration;
    requireStep(control.kind === "selectable", 1, "The transition session has no selectable configuration port.");
    const completeTurn = async (turn: AgentProviderStartTurnInput, step: number) => {
      const outputs = await runTurn(session, turn);
      const terminal = outputs.findLast((output) => output.kind === "event" && output.event.type === "turn.completed");
      requireStep(terminal?.kind === "event" && terminal.event.type === "turn.completed"
        && terminal.event.payload.outcome === "completed", step, "The turn did not complete successfully.");
      return outputs;
    };
    const selectModel = async (catalog: AgentConfigurationCatalog, model: string, step: number) => {
      const selected = await control.applyConfigurationSelection({
        selection: {
          key: modelKey,
          expectedCatalogRevision: catalog.revision,
          expectedFieldRevision: selectField(catalog, modelKey, step).revision,
          value: { fieldKind: "single_select", optionId: model },
        },
      });
      requireStep(selected.status === settlement, step, `Model selection settled as "${selected.status}", expected "${settlement}".`);
      const updated = await control.listConfiguration();
      requireStep(selectField(updated, modelKey, step).currentValue === model, step, `Model "${model}" did not become current.`);
      return { updated, outputs: selected.outputs ?? [] };
    };
    const requirePairWrite = async (step: number) => {
      const writes = await readWrites?.(session.binding, step);
      requireStep(writes === undefined || (writes.some((record) => record.model === a.model)
        && writes.some((record) => record.effectiveModel === a.model && record.value === a.value)), step,
        `Native trace did not write model "${a.model}" with "${a.value}".`);
    };

    const opened = await control.listConfiguration();
    requireStep(selectField(opened, modelKey, 1).currentValue === a.model, 1, `Opening model "${a.model}" is not current.`);
    requireStep(selectField(opened, dependentKey, 1).currentValue === a.value, 1, `Opening value "${a.value}" is not current.`);
    const openingMenu = dependentMenu(opened, fixture, a.model, 1);
    requireStep(openingMenu.some(({ optionId }) => optionId === a.value), 1, `Model "${a.model}" did not list "${a.value}".`);
    await completeTurn(turns[0], 1);
    await requirePairWrite(1);

    const beforeSwitch = await control.listConfiguration();
    const switchMenu = dependentMenu(beforeSwitch, fixture, b.model, 2);
    requireStep(!switchMenu.some(({ optionId }) => optionId === a.value), 2, `Model "${b.model}" still lists "${a.value}".`);
    const switched = await selectModel(beforeSwitch, b.model, 2);
    const published = dependentVocabulary([opened, beforeSwitch, switched.updated], fixture);
    const switchOutputs = await completeTurn(turns[1], 2);
    const writes = await readWrites?.(session.binding, 2);
    const warning = [...switched.outputs, ...switchOutputs].some((output) => output.kind === "event"
      && output.event.type === "runtime.warning" && output.event.payload.code === warningCode
      && namedOptions(output.event.payload.message, published).has(a.value));
    const issues: string[] = [];
    if (!warning) issues.push(`Warning "${warningCode}" did not name "${a.value}".`);
    if (writes !== undefined) {
      if (!writes.some((record) => record.model === b.model)) issues.push(`Native trace did not write model "${b.model}".`);
      if (writes.some((record) => record.value === a.value)) issues.push(`Native trace wrote the omitted value "${a.value}".`);
    }
    requireStep(issues.length === 0, 2, issues.join(" "));

    const returned = await selectModel(await control.listConfiguration(), a.model, 3);
    requireStep(dependentMenu(returned.updated, fixture, a.model, 3).some(({ optionId }) => optionId === a.value), 3,
      `Model "${a.model}" did not list "${a.value}" after switching back.`);
    await completeTurn(turns[2], 3);
    await requirePairWrite(3);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await session.close({ reason: failure === undefined ? "idle" : "contract_rejected" });
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure.error, error], "Transition conformance and cleanup failed.", { cause: failure.error });
      throw error;
    }
  }
}
