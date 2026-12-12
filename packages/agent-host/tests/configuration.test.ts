// ------------------------------------------------------------------------------------------------
//                configuration.test.ts - Session configuration from the instance catalog
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentConfigurationCatalog, AgentConfigurationField, AgentConfigurationValue } from "@agen-ai/agent-protocol";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostError } from "../src/index.js";
import { cwd, fakeCapabilities, fakeHost } from "./fixtures.js";

const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;
const dependentHost = () => fakeHost({ fake: { dependentOptions: true } });

function openedSelections(fake: FakeAgentProvider, sessionId: string) {
  const configuration = fake.snapshot().sessionConfigurations[sessionId];
  if (configuration?.kind !== "selected") return undefined;
  return Object.fromEntries(configuration.selections.map(({ key, value }) =>
    [key, value.fieldKind === "single_select" ? value.optionId : value.value]));
}

interface CatalogHostOptions {
  readonly modelMutable?: boolean;
  readonly effortMutable?: boolean;
  readonly textKeys?: readonly string[];
  readonly duringList?: () => void;
}

const textField = (key: string): AgentConfigurationField => ({
  key, revision: 1, label: key, scope: "session", applicationTiming: "next_session", mutable: true,
  fieldKind: "bounded_text", currentValue: "", maxLength: 4_000, multiline: false,
});

/** An instance whose catalog carries a current effort `low` that `fake-model-2`'s menu lacks. */
function catalogHost({ modelMutable = true, effortMutable = true, textKeys = [], duringList }: CatalogHostOptions = {}) {
  const effort = (optionId: string) => ({ optionId, label: optionId });
  const catalog: AgentConfigurationCatalog = {
    revision: 1,
    fields: [{
      key: "model", revision: 1, label: "Model", scope: "session", applicationTiming: "next_session",
      mutable: modelMutable, fieldKind: "single_select", currentValue: "fake-model",
      options: [
        { optionId: "fake-model", label: "Fake model",
          dependentOptions: [{ fieldKey: "reasoning_effort", options: ["fake-default", "low"].map(effort) }] },
        { optionId: "fake-model-2", label: "Fake model 2",
          dependentOptions: [{ fieldKey: "reasoning_effort", options: ["fake-default", "high"].map(effort) }] },
      ],
    }, {
      key: "reasoning_effort", revision: 1, label: "Reasoning effort", scope: "session", applicationTiming: "next_session",
      mutable: effortMutable, fieldKind: "single_select", currentValue: "low", options: ["fake-default", "high", "low"].map(effort),
    }, ...textKeys.map(textField)],
  };
  return fakeHost({ fake: { dependentOptions: true }, driver: (fake) => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, configuration: { listConfiguration: async () => {
      duringList?.();
      return catalog;
    } } };
  } }) });
}

test("the instance catalog is readable before any session opens", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const catalog = await host.listConfiguration(instanceId);
  assert.deepEqual(catalog.fields.map((field) => field.key), ["model"]);
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("a session opens at the harness defaults and an application choice reaches the provider", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const defaults = await host.openSession({ instanceId, cwd, sessionId: "configuration:defaults" });
  const chosen = await host.openSession({ instanceId, cwd, sessionId: "configuration:chosen", configuration: { model: "fake-model-2" } });
  const opened = fake.snapshot().sessionConfigurations;
  const model = (sessionId: string) => {
    const configuration = opened[sessionId];
    return configuration?.kind === "selected" ? configuration.selections : undefined;
  };
  assert.deepEqual(model(defaults.sessionId), [{ key: "model", fieldRevision: 1, value: { fieldKind: "single_select", optionId: "fake-model" } }]);
  assert.deepEqual(model(chosen.sessionId), [{ key: "model", fieldRevision: 1, value: { fieldKind: "single_select", optionId: "fake-model-2" } }]);
  await host.dispose();
});

test("an unknown key or option is refused before any session opens", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const choices: readonly Readonly<Record<string, string | AgentConfigurationValue>>[] = [
    { effort: "high" }, { model: "fake-model-3" }, { model: { fieldKind: "boolean", value: true } },
  ];
  for (const configuration of choices) {
    await assert.rejects(host.openSession({ instanceId, cwd, configuration }), hostError("agent_host_configuration_invalid"));
  }
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("a selectable provider that publishes no instance catalog is refused", async () => {
  const { fake, host, instanceId } = await fakeHost({ fake: { instanceConfiguration: false } });
  await assert.rejects(host.listConfiguration(instanceId), hostError("agent_host_configuration_unavailable"));
  await assert.rejects(host.openSession({ instanceId, cwd }), hostError("agent_host_configuration_unavailable"));
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("a managed instance refuses choices without reading their values", async () => {
  const { fake, host, instanceId } = await fakeHost({ fake: { capabilities: fakeCapabilities({ configuration: { kind: "managed" } }) } });
  const unread = Object.defineProperty({}, "model", { enumerable: true, get: () => assert.fail("a managed opening read a choice") });
  await assert.rejects(host.openSession({ instanceId, cwd, configuration: unread as Record<string, string> }),
    hostError("agent_host_configuration_invalid"));
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("a model opens with an effort only that model lists, whatever the default model's effort list offers", async () => {
  const { fake, host, instanceId } = await dependentHost();
  const instanceEfforts = (await host.listConfiguration(instanceId)).fields.find(({ key }) => key === "reasoning_effort");
  assert.deepEqual(instanceEfforts?.fieldKind === "single_select" && instanceEfforts.options.map(({ optionId }) => optionId), ["fake-default", "low"]);
  const opened = await host.openSession({ instanceId, cwd, sessionId: "configuration:pair",
    configuration: { model: "fake-model-2", reasoning_effort: "high" } });
  assert.deepEqual(openedSelections(fake, opened.sessionId), { model: "fake-model-2", reasoning_effort: "high" });
  await host.dispose();
});

test("an effort the chosen model does not list is refused before any session opens (control)", async () => {
  const { fake, host, instanceId } = await dependentHost();
  const refused: readonly Readonly<Record<string, string>>[] = [{ model: "fake-model", reasoning_effort: "high" }, { reasoning_effort: "high" }];
  for (const configuration of refused) {
    await assert.rejects(host.openSession({ instanceId, cwd, configuration }), hostError("agent_host_configuration_invalid"));
  }
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("choices are checked together whatever their order", async () => {
  const { fake, host, instanceId } = await dependentHost();
  const reversed = await host.openSession({ instanceId, cwd, sessionId: "configuration:reversed",
    configuration: { reasoning_effort: "high", model: "fake-model-2" } });
  assert.deepEqual(openedSelections(fake, reversed.sessionId), { model: "fake-model-2", reasoning_effort: "high" });
  await host.dispose();
});

test("an effort alone uses the flat list when the current model has no menu (control)", async () => {
  const { fake, host, instanceId } = await dependentHost();
  const effortOnly = await host.openSession({ instanceId, cwd, sessionId: "configuration:effort",
    configuration: { reasoning_effort: "low" } });
  assert.deepEqual(openedSelections(fake, effortOnly.sessionId), { model: "fake-default", reasoning_effort: "low" });
  await host.dispose();
});

test("an effort alone is checked against the current model's menu, not the flat list", async () => {
  const { fake, host, instanceId } = await catalogHost();
  await assert.rejects(host.openSession({ instanceId, cwd, configuration: { reasoning_effort: "high" } }),
    hostError("agent_host_configuration_invalid"));
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  const opened = await host.openSession({ instanceId, cwd, sessionId: "configuration:effort-menu",
    configuration: { reasoning_effort: "fake-default" } });
  assert.deepEqual(openedSelections(fake, opened.sessionId), { model: "fake-model", reasoning_effort: "fake-default" });
  await host.dispose();
});

test("a carried value the chosen model does not offer is refused with its field named, and a fixed one names the remedy", async () => {
  for (const [effortMutable, remedy] of [[true, "choose a value for it"], [false, "choose options that offer its fixed value"]] as const) {
    const { fake, host, instanceId } = await catalogHost({ effortMutable });
    await assert.rejects(host.openSession({ instanceId, cwd, configuration: { model: "fake-model-2" } }),
      (error: unknown) => hostError("agent_host_configuration_invalid")(error)
        && (error as Error).message.includes('"reasoning_effort"') && (error as Error).message.endsWith(`${remedy}.`));
    assert.deepEqual(fake.snapshot().createdSessionIds, []);
    await host.dispose();
  }
});

test("a choice for an immutable field is refused, even at its current value, while the field keeps it (control)", async () => {
  const { fake, host, instanceId } = await catalogHost({ modelMutable: false });
  await assert.rejects(host.openSession({ instanceId, cwd, configuration: { model: "fake-model" } }),
    hostError("agent_host_configuration_invalid"));
  const opened = await host.openSession({ instanceId, cwd, sessionId: "configuration:immutable",
    configuration: { reasoning_effort: "fake-default" } });
  assert.deepEqual(openedSelections(fake, opened.sessionId), { model: "fake-model", reasoning_effort: "fake-default" });
  await host.dispose();
});

test("only the choices' own keys count", async () => {
  const { fake, host, instanceId } = await dependentHost();
  const inherited = Object.assign(Object.create({ model: "fake-model-2" }) as Record<string, string>, { reasoning_effort: "low" });
  const opened = await host.openSession({ instanceId, cwd, sessionId: "configuration:own", configuration: inherited });
  assert.deepEqual(openedSelections(fake, opened.sessionId), { model: "fake-default", reasoning_effort: "low" });
  await host.dispose();
});

test("an explicit undefined choice is refused (control)", async () => {
  const { fake, host, instanceId } = await dependentHost();
  await assert.rejects(host.openSession({ instanceId, cwd,
    configuration: { model: undefined } as unknown as Record<string, string> }), hostError("agent_host_configuration_invalid"));
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});

test("the choices are read once, before the catalog is listed", async () => {
  const choices: Record<string, string> = Object.assign(Object.create({ model: "fake-model-2" }) as Record<string, string>, { model: "fake-model" });
  let opening = false;
  const { fake, host, instanceId } = await catalogHost({ duringList: () => { if (opening) delete choices.model; } });
  opening = true;
  const opened = await host.openSession({ instanceId, cwd, sessionId: "configuration:snapshot", configuration: choices });
  assert.deepEqual(openedSelections(fake, opened.sessionId), { model: "fake-model", reasoning_effort: "low" });
  await host.dispose();
});

test("an opening over the protocol's size limit is refused as a whole, without blaming an offered choice", async () => {
  const textKeys = Array.from({ length: 9 }, (_, index) => `z-note-${index}`);
  const { fake, host, instanceId } = await catalogHost({ textKeys });
  const configuration = { model: "fake-model", ...Object.fromEntries(textKeys.map((key) =>
    [key, { fieldKind: "bounded_text", value: "x".repeat(4_000) } as const])) };
  await assert.rejects(host.openSession({ instanceId, cwd, configuration }), (error: unknown) =>
    hostError("agent_host_configuration_invalid")(error)
      && (error as Error).message.includes("cannot exceed 32768 serialized bytes")
      && !(error as Error).message.includes('"model"'));
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await host.dispose();
});
