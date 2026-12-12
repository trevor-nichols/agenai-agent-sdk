// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.test.ts - Instance configuration port coverage
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  parseAgentCapabilities,
  parseAgentConfigurationRevisionId,
  parseAgentSessionConfigurationFor,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentConfigurationCatalog,
  type AgentOperationInputCapability,
  type AgentSessionConfiguration,
} from "@agen-ai/agent-protocol";

import {
  AgentProviderContractError,
  AgentProviderRegistryError,
  createAgentProviderRegistry,
  type AgentInstanceConfigurationPort,
  type AgentProviderDriver,
} from "../src/index.js";
import {
  AgentProviderConformanceError,
  createFakeAgentProvider,
  findConfigurationDependentOptionsIssue,
  runAgentProviderConformance,
  type FakeAgentProviderOptions,
} from "../src/testing/index.js";

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

function withConfiguration(
  driver: AgentProviderDriver,
  configuration: (declared: AgentInstanceConfigurationPort | undefined) => AgentInstanceConfigurationPort,
): AgentProviderDriver {
  return {
    ...driver,
    async materialize(definition) {
      const instance = await driver.materialize(definition);
      return { ...instance, configuration: configuration(instance.configuration) };
    },
  };
}

const conformanceScenario = (fake: ReturnType<typeof createFakeAgentProvider>, driver: AgentProviderDriver) => ({
  driver,
  definition: fake.definition,
  workingDirectory: "/workspace",
  configuration: { kind: "managed" as const, revision: parseAgentConfigurationRevisionId("instance-configuration:1") },
  createSessionId: parseAgentSessionId("instance-configuration:create"),
  resumeSessionId: parseAgentSessionId("instance-configuration:resume"),
  abortedSessionId: parseAgentSessionId("instance-configuration:aborted"),
  interruptionSessionId: parseAgentSessionId("instance-configuration:interrupt"),
  configurationSelection: {
    key: "model", expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: "single_select" as const, optionId: "fake-model-2" },
  },
  turn: { turnId: parseAgentTurnId("instance-configuration:turn"), interactionMode: "default" as const, parts: [{ type: "text" as const, text: "test" }] },
  interruptionTurn: { turnId: parseAgentTurnId("instance-configuration:unused"), interactionMode: "default" as const, parts: [{ type: "text" as const, text: "unused" }] },
  resolutionFor() { throw new Error("Unexpected request."); },
});

function selectableOnlyFake(options: Pick<FakeAgentProviderOptions, "dependentOptions" | "instanceConfiguration"> = {}) {
  const base = createFakeAgentProvider().capabilities;
  return createFakeAgentProvider({
    ...options,
    capabilities: parseAgentCapabilities({
      ...base,
      sessions: { create: true, resume: true, branch: { kind: "unsupported" } },
      turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
      requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
      operations: { kind: "unsupported" }, collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
    }),
  });
}

// ------------------------------------------------------------------------------------------------
//                Instance Catalog and Input Capability
// ------------------------------------------------------------------------------------------------

test("an instance publishes its configuration catalog before any session opens", async () => {
  const fake = createFakeAgentProvider();
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  const catalog = await registry.requireInstance(fake.definition.instanceId).configuration?.listConfiguration();
  assert.deepEqual(catalog?.fields.map((field) => [field.key, field.fieldKind === "single_select" ? field.currentValue : null]), [["model", "fake-model"]]);
  assert.deepEqual(fake.snapshot().createdSessionIds, []);
  await registry.dispose();
});

test("the registry refuses an invalid instance catalog and an input capability wider than declared", async (t) => {
  const fake = createFakeAgentProvider();
  const declared = fake.capabilities.input;
  const images = declared.images;
  if (images.kind !== "supported") throw new Error("The fake declares image input.");
  const narrower: AgentOperationInputCapability = { ...declared, images: { kind: "unsupported" } };
  const cases = [
    { name: "a current value outside its options", list: () => ({ revision: 1, fields: [{
      key: "model", revision: 1, label: "Model", scope: "session" as const, applicationTiming: "next_session" as const,
      mutable: true, fieldKind: "single_select" as const, currentValue: "absent", options: [{ optionId: "fake-model", label: "Fake model" }],
    }] }), read: undefined, code: "invalid_inventory" },
    { name: "more images than declared", list: undefined, read: () => ({ ...declared, images: { ...images, maxImages: images.maxImages + 1 } }), code: "input_capability_mismatch" },
    { name: "an input capability that does not parse", list: undefined, read: () => ({ ...declared, text: false }), code: "input_capability_mismatch" },
  ] as const;
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const driver = withConfiguration(fake.driver, (base) => ({
        listConfiguration: entry.list ?? base!.listConfiguration,
        ...(entry.read === undefined ? {} : { readInputCapability: entry.read as AgentInstanceConfigurationPort["readInputCapability"] }),
      } as AgentInstanceConfigurationPort));
      const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
      const port = registry.requireInstance(fake.definition.instanceId).configuration!;
      const read = Promise.resolve(entry.read === undefined
        ? port.listConfiguration()
        : port.readInputCapability!({ declared }));
      await assert.rejects(read, (error: unknown) => error instanceof AgentProviderContractError && error.code === entry.code);
      await registry.dispose();
    });
  }
  const accepting = withConfiguration(fake.driver, (base) => ({ ...base!, readInputCapability: () => narrower }));
  const registry = await createAgentProviderRegistry({ drivers: [accepting], definitions: [fake.definition] });
  assert.deepEqual(await registry.requireInstance(fake.definition.instanceId).configuration?.readInputCapability?.({ declared }), narrower);
  await registry.dispose();
});

test("onProviderSettled observes the provider's own read after the caller aborted, and runs at once when no read started", async () => {
  const fake = createFakeAgentProvider();
  const effects: string[] = [];
  let finish!: () => void;
  const driver = withConfiguration(fake.driver, (base) => ({
    async listConfiguration({ signal } = {}) {
      effects.push(`read entered, signal ${signal?.aborted === false ? "live" : "missing"}`);
      await new Promise<void>((resolve) => { finish = resolve; });
      return base!.listConfiguration();
    },
  }));
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  const port = registry.requireInstance(fake.definition.instanceId).configuration!;
  const caller = new AbortController();
  const reading = Promise.resolve(port.listConfiguration({ signal: caller.signal, onProviderSettled: () => effects.push("provider settled") }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  caller.abort();
  await assert.rejects(reading, (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.deepEqual(effects, ["read entered, signal live"]);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(effects, ["read entered, signal live", "provider settled"]);
  await assert.rejects(Promise.resolve(port.listConfiguration({ signal: caller.signal, onProviderSettled: () => effects.push("never started") })));
  assert.deepEqual(effects.at(-1), "never started");
  await registry.dispose();
});

test("a settlement observer that throws or rejects leaves the read's result unchanged and escapes nowhere", async () => {
  const fake = createFakeAgentProvider();
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  const port = registry.requireInstance(fake.definition.instanceId).configuration!;
  const escaped: unknown[] = [];
  const onEscape = (error: unknown) => { escaped.push(error); };
  process.on("unhandledRejection", onEscape);
  try {
    const plain = await port.listConfiguration();
    const thrown = await port.listConfiguration({ onProviderSettled: () => { throw new Error("The observer failed."); } });
    const rejected = await port.listConfiguration({ onProviderSettled: async () => { throw new Error("The observer rejected."); } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual([thrown, rejected], [plain, plain]);
    assert.deepEqual(escaped, []);
  } finally {
    process.off("unhandledRejection", onEscape);
    await registry.dispose();
  }
});

test("a managed provider that declares an instance configuration port is refused at registry creation", async () => {
  const fake = createFakeAgentProvider({ capabilities: parseAgentCapabilities({
    ...createFakeAgentProvider().capabilities, configuration: { kind: "managed" },
  }) });
  const driver = withConfiguration(fake.driver, () => ({ listConfiguration: () => ({ revision: 1, fields: [] }) }));
  await assert.rejects(
    createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] }),
    (error: unknown) => error instanceof AgentProviderRegistryError && error.code === "instance_contract_mismatch",
  );
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});

// ------------------------------------------------------------------------------------------------
//                Conformance
// ------------------------------------------------------------------------------------------------

test("conformance opens at the instance catalog's harness defaults, and a driver without the port keeps the scenario configuration", async () => {
  const withoutPort = selectableOnlyFake({ instanceConfiguration: false });
  const scenario = conformanceScenario(withoutPort, withoutPort.driver);
  const selected = {
    kind: "selected" as const, revision: scenario.configuration.revision, catalogRevision: 1,
    selections: [{ key: "model", fieldRevision: 1, value: { fieldKind: "single_select" as const, optionId: "fake-model-2" } }],
  };
  const plain = await runAgentProviderConformance({ ...scenario, configuration: selected });
  const registry = await createAgentProviderRegistry({ drivers: [withoutPort.driver], definitions: [withoutPort.definition] });
  assert.equal("configuration" in registry.requireInstance(withoutPort.definition.instanceId), false);
  await registry.dispose();
  assert.equal(plain.checks.includes("instance_configuration"), false);
  assert.deepEqual(withoutPort.snapshot().sessionConfigurations["instance-configuration:create"], selected);

  const withPort = selectableOnlyFake();
  const narrowing = withConfiguration(withPort.driver, (base) => ({
    ...base!, readInputCapability: ({ declared }) => ({ ...declared, images: { kind: "unsupported" } }),
  }));
  const report = await runAgentProviderConformance(conformanceScenario(withPort, narrowing));
  const configurationIndex = report.checks.indexOf("configuration");
  assert.deepEqual(report.checks.slice(configurationIndex, configurationIndex + 3),
    ["configuration", "instance_configuration", "instance_input_capability"]);
  assert.deepEqual(withPort.snapshot().sessionConfigurations["instance-configuration:create"], {
    ...selected, selections: [{ ...selected.selections[0], value: { fieldKind: "single_select", optionId: "fake-model" } }],
  });
});

test("conformance refuses an instance catalog whose fields differ from the session catalog", async () => {
  const fake = selectableOnlyFake();
  const driver = withConfiguration(fake.driver, () => ({ listConfiguration: () => ({ revision: 1, fields: [{
    key: "effort", revision: 1, label: "Effort", scope: "session", applicationTiming: "next_session",
    mutable: true, fieldKind: "boolean", currentValue: false,
  }] }) }));
  await assert.rejects(runAgentProviderConformance(conformanceScenario(fake, driver)),
    (error: unknown) => error instanceof Error && "check" in error && error.check === "instance_configuration");
});

function selectModel(model: string, effort: string): AgentSessionConfiguration {
  return {
    kind: "selected",
    revision: parseAgentConfigurationRevisionId("instance-configuration:explicit"),
    catalogRevision: 1,
    selections: [
      { key: "model", fieldRevision: 1, value: { fieldKind: "single_select", optionId: model } },
      { key: "reasoning_effort", fieldRevision: 1, value: { fieldKind: "single_select", optionId: effort } },
    ],
  };
}

test("the opt-in fake lists explicit session selections and accepts an effort retained outside the model menu", async () => {
  const fake = selectableOnlyFake({ dependentOptions: true });
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [fake.definition] });
  try {
    const instance = registry.requireInstance(fake.definition.instanceId);
    const catalog = await instance.configuration!.listConfiguration();
    const [model, effort] = catalog.fields;
    assert.equal(model?.currentValue, "fake-default");
    assert.equal(effort?.fieldKind, "single_select");
    assert.deepEqual(effort.options.map((option) => option.optionId), ["fake-default", "low"]);

    const openings = [
      {
        model: "fake-model-2",
        configuration: parseAgentSessionConfigurationFor(catalog, selectModel("fake-model-2", "high")),
        effortOptions: ["fake-default", "high", "low"],
      },
      {
        model: "fake-model",
        configuration: selectModel("fake-model", "high"),
        effortOptions: ["fake-default", "low"],
      },
    ];
    for (const opening of openings) {
      const session = await instance.adapter.createSession({
        sessionId: parseAgentSessionId(`instance-configuration:${opening.model}`),
        workingDirectory: "/workspace",
        configuration: opening.configuration,
        onBindingCreated() {},
      });
      try {
        assert.equal(session.configuration.kind, "selectable");
        const listed = await session.configuration.listConfiguration();
        assert.deepEqual(listed.fields.map((field) => [field.key, field.currentValue]),
          [["model", opening.model], ["reasoning_effort", "high"]]);
        const listedModel = listed.fields.find((field) => field.key === "model");
        assert.equal(listedModel?.fieldKind, "single_select");
        const current = listedModel.options.find((option) => option.optionId === listedModel.currentValue);
        const menu = current?.dependentOptions?.find((entry) => entry.fieldKey === "reasoning_effort");
        assert.deepEqual(menu?.options.map((option) => option.optionId), opening.effortOptions);
        assert.equal(findConfigurationDependentOptionsIssue(listed), undefined);
      } finally {
        await session.close({ reason: "idle" });
      }
    }
  } finally {
    await registry.dispose();
  }

  const plain = await runAgentProviderConformance(conformanceScenario(fake, fake.driver));
  assert.ok(plain.checks.includes("instance_configuration"));

  const retained = selectableOnlyFake({ dependentOptions: true, instanceConfiguration: false });
  const report = await runAgentProviderConformance({
    ...conformanceScenario(retained, retained.driver),
    configuration: selectModel("fake-model", "high"),
  });
  assert.ok(report.checks.includes("configuration"));
});

const missingHigh = 'Configuration field "reasoning_effort" is missing option "high" required by "model" option "fake-model-2".';

test("conformance diagnoses a missing dependent option in the instance catalog", async () => {
  const fake = selectableOnlyFake({ dependentOptions: true });
  const instanceDriver = withConfiguration(fake.driver, (base) => ({
    async listConfiguration() {
      const catalog = await base!.listConfiguration();
      const inconsistent: AgentConfigurationCatalog = {
        ...catalog,
        fields: catalog.fields.map((field) => field.key === "model" && field.fieldKind === "single_select"
          ? { ...field, currentValue: "fake-model-2" }
          : field),
      };
      assert.equal(findConfigurationDependentOptionsIssue(inconsistent), missingHigh);
      return inconsistent;
    },
  }));
  await assert.rejects(runAgentProviderConformance(conformanceScenario(fake, instanceDriver)),
    (error) => error instanceof AgentProviderConformanceError && error.check === "instance_configuration" && error.message === missingHigh);
});

test("conformance diagnoses a missing dependent option in the session catalog", async () => {
  const sessionFake = selectableOnlyFake({ dependentOptions: true, instanceConfiguration: false });
  const sessionDriver: AgentProviderDriver = {
    ...sessionFake.driver,
    async materialize(definition) {
      const instance = await sessionFake.driver.materialize(definition);
      return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
        const session = await instance.adapter.createSession(input);
        const configuration = session.configuration;
        assert.equal(configuration.kind, "selectable");
        return { ...session, configuration: { ...configuration, async listConfiguration() {
          const catalog = await configuration.listConfiguration();
          return { ...catalog, fields: catalog.fields.map((field) =>
            field.key === "reasoning_effort" && field.fieldKind === "single_select"
              ? { ...field, options: field.options.filter((option) => option.optionId !== "high") }
              : field) };
        } } };
      } } };
    },
  };
  await assert.rejects(runAgentProviderConformance({
    ...conformanceScenario(sessionFake, sessionDriver),
    configuration: selectModel("fake-model-2", "low"),
  }), (error) => error instanceof AgentProviderConformanceError && error.check === "configuration" && error.message === missingHigh);
});
