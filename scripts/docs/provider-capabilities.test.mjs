// ------------------------------------------------------------------------------------------------
//                provider-capabilities.test.mjs - Matrix generator rendering and gap failures
// ------------------------------------------------------------------------------------------------

import { safeParseAgentCapabilities } from "@agen-ai/agent-protocol";
import assert from "node:assert/strict";
import test from "node:test";

import {
  assertGaps, capabilities, cells, decodeTable, generator, namedRows, Raw, rowLabels, toSource,
} from "./test-support/provider-capability-fixtures.mjs";

const CODEX = "Codex (`@agen-ai/provider-codex`)";

/** The rows the capabilities fill, in table order, as a gap line lists them. */
async function capabilityRows(t) {
  const { run, read } = await generator(t);
  assert.equal((await run([])).status, 0);
  const labels = rowLabels(await read());
  const rows = labels.slice(labels.indexOf("Login flows the provider starts"), labels.indexOf("Capability source"));
  return (extra = []) => {
    const all = [...rows, ...extra];
    return `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
  };
}

// ------------------------------------------------------------------------------------------------
//                Rendering
// ------------------------------------------------------------------------------------------------

test("writes a gap-free matrix that shows an SDK package beside its command", async (t) => {
  const { run, read } = await generator(t, (directory, exports) => {
    if (directory !== "provider-claude-code") return;
    Object.assign(exports.CLAUDE_CODE_PROVIDER_DESCRIPTION.harness, {
      kind: "sdk", sdkPackage: "@anthropic-ai/claude-agent-sdk", command: "claude",
    });
  });

  const written = await run([]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout, "Wrote provider-capabilities.md.\n");
  const markdown = await read();
  assert.deepEqual(decodeTable(markdown).get("Harness"), [
    "cli: command codex", "cli: command grok_build", "cli: command opencode", "cli: command cursor_sdk",
    "sdk: package @anthropic-ai/claude-agent-sdk, command claude",
  ]);
  assert.equal(cells(markdown, "Harness")[4], "sdk&#58; package `@anthropic-ai/claude-agent-sdk`, command `claude`");
  assert.deepEqual(cells(markdown, "Platforms"), Array(5).fill("macOS, Linux"));
  assert.deepEqual(cells(markdown, "Steering"), Array(5).fill("`unsupported`"));
  assert.ok(markdown.endsWith("## Gaps\n\nEvery provider exports a complete `ProviderDescription`.\n"));

  const checked = await run(["--check"]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout, "Provider capability matrix is current.\n");
});

// ------------------------------------------------------------------------------------------------
//                Gaps
// ------------------------------------------------------------------------------------------------

test("fails while a root entry exports no description, even once the matrix showing it is current", async (t) => {
  const { run, read } = await generator(t, (directory, exports) => {
    if (directory !== "provider-cursor") return;
    delete exports.CURSOR_PROVIDER_DESCRIPTION;
    exports.createCursorCapabilities = capabilities("cursor_sdk", ["browser"]);
  });
  const gap = "Cursor (`@agen-ai/provider-cursor`): The root entry exports no `ProviderDescription`: the Harness, "
    + "Installation, Platforms, API-key route, Logged-in harness logins, Other harness-documented credentials and "
    + "Recorded against rows have no value.";

  await assertGaps(run, [gap]);
  const markdown = await read();
  assert.equal(cells(markdown, "Harness")[3], "not exported");
  assert.equal(cells(markdown, "Capability source")[3], "`createCursorCapabilities()` with default options");
  assert.ok(markdown.endsWith(`- ${gap}\n`));
});

for (const [name, value, shown] of [["null", null, "`null`"], ["a list", [], "a list"], ["a string", "text", "`\"text\"`"]]) {
  test(`fails when the description export is ${name}, naming every row it would fill, its capability source included`, async (t) => {
    const { run, read } = await generator(t, (directory, exports) => {
      if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION = value;
    });
    const written = await run([]);
    const [header, gap, ...rest] = written.stderr.split("\n");
    assert.equal(written.status, 1);
    assert.equal(header, "The provider capability matrix has gaps:");
    assert.deepEqual(rest, [""]);
    assert.ok(gap.startsWith(`- ${CODEX}: \`CODEX_PROVIDER_DESCRIPTION\` is ${shown}, not an object: the `), gap);
    assert.deepEqual(namedRows(gap), rowLabels(await read()).filter((label) => label !== "Package").sort());
    assert.equal(cells(await read(), "Capability source")[0], "not exported");
    assert.equal((await run(["--check"])).stderr, written.stderr);
  });
}

test("names the field when a row renders no value although every field it reads is valid", async (t) => {
  const { run, read } = await generator(t, (directory, exports) => {
    if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION.platforms = [];
  });
  await assertGaps(run, [`${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.platforms\` rendered no visible value: the Platforms row has no value.`]);
  assert.equal(cells(await read(), "Platforms")[0], "not exported");
});

test("names each field whose getter throws, even when two throw the same message", async (t) => {
  const { run } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    const rest = { ...exports.CODEX_PROVIDER_DESCRIPTION };
    delete rest.recordedRelease;
    delete rest.displayName;
    const broken = (field) => `Object.defineProperty(OBJECT, ${JSON.stringify(field)}, { enumerable: true, get() { throw new Error("broken"); } })`;
    exports.CODEX_PROVIDER_DESCRIPTION = new Raw(broken("displayName").replace("OBJECT", broken("recordedRelease").replace("OBJECT", toSource(rest))));
  });
  await assertGaps(run, [
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.recordedRelease\` could not be read: broken: the Recorded against row has no value.`,
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.displayName\` could not be read: broken.`,
  ]);
});

const withHidden = (object, key, descriptor) => {
  const rest = { ...object };
  delete rest[key];
  return new Raw(`Object.defineProperty(${toSource(rest)}, ${JSON.stringify(key)}, ${descriptor})`);
};

for (const [name, change, accepted] of [
  ["an inherited extra key", (capabilities) => ({
    ...capabilities, turns: new Raw(`Object.assign(Object.create({ wrong: true }), ${toSource(capabilities.turns)})`),
  }), false],
  ["a required key that is not enumerable", (capabilities) =>
    withHidden(capabilities, "providerKey", `{ value: ${JSON.stringify(capabilities.providerKey)}, enumerable: false }`), true],
  ["a required key from a stable prototype getter", ({ providerKey, ...rest }) =>
    new Raw(`Object.assign(Object.create({ get providerKey() { return ${JSON.stringify(providerKey)}; } }), ${toSource(rest)})`), true],
]) {
  test(`gives the protocol parser's own verdict on the exported capabilities with ${name}`, async (t) => {
    const { run, exported } = await generator(t, (directory, exports) => {
      if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION.capabilities = change(exports.CODEX_PROVIDER_DESCRIPTION.capabilities);
    });
    const direct = safeParseAgentCapabilities((await exported("provider-codex")).CODEX_PROVIDER_DESCRIPTION.capabilities);
    assert.equal(direct.success, accepted);
    const [written, checked] = [await run([]), await run(["--check"])];
    assert.equal(written.status, accepted ? 0 : 1, written.stderr);
    assert.equal(checked.status, accepted ? 0 : 1, checked.stderr);
    if (!accepted) assert.match(written.stderr, /`CODEX_PROVIDER_DESCRIPTION\.capabilities\.turns` has unknown fields: Unrecognized/u);
  });
}

test("judges the capabilities from their only read, rejecting what the protocol parser rejects though a later read differs", async (t) => {
  const rows = await capabilityRows(t);
  const { run, exported } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    const { capabilities: declared, ...rest } = exports.CODEX_PROVIDER_DESCRIPTION;
    exports.CODEX_PROVIDER_DESCRIPTION = new Raw(`Object.defineProperty(${toSource(rest)}, "capabilities", { enumerable: true, `
      + `get: (() => { let reads = 0; return () => (reads += 1) === 1 ? { ...${toSource(declared)}, extra: true } : null; })() })`);
  });
  const direct = safeParseAgentCapabilities((await exported("provider-codex")).CODEX_PROVIDER_DESCRIPTION.capabilities);
  assert.equal(direct.success, false);
  await assertGaps(run, [
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities\` has unknown fields: Unrecognized key(s) in object&#58; 'extra'.`,
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities\` was rejected by the protocol parser: the ${rows()} rows have no value.`,
  ]);
});

test("names the capabilities when reading them, or the protocol parser's reading of them, throws", async (t) => {
  const rows = await capabilityRows(t);
  const broken = "{ enumerable: true, get() { throw new Error(\"broken\"); } }";
  const { run: inner } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    const { turns } = exports.CODEX_PROVIDER_DESCRIPTION.capabilities;
    exports.CODEX_PROVIDER_DESCRIPTION.capabilities.turns = withHidden(turns, "steer", broken);
  });
  await assertGaps(inner, [`${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities\` could not be read by the protocol parser: broken: `
    + `the ${rows()} rows have no value.`]);
  const { run: outer } = await generator(t, (directory, exports) => {
    if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION = withHidden(exports.CODEX_PROVIDER_DESCRIPTION, "capabilities", broken);
  });
  await assertGaps(outer, [`${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities\` could not be read: broken: `
    + `the ${rows(["Capability source"])} rows have no value.`]);
});

test("names a list entry whose presence cannot be checked", async (t) => {
  const { run } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    const platforms = toSource(exports.CODEX_PROVIDER_DESCRIPTION.platforms);
    exports.CODEX_PROVIDER_DESCRIPTION.platforms = new Raw(`new Proxy(${platforms}, { has() { throw new Error("broken"); } })`);
  });
  await assertGaps(run, [
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.platforms.0\` could not be read: broken: the Platforms row has no value.`,
    `${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.platforms.1\` could not be read: broken: the Platforms row has no value.`,
  ]);
});

test("fails when two packages claim the same provider key, naming both", async (t) => {
  const { run } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    exports.CODEX_PROVIDER_KEY = "grok_build";
    exports.CODEX_PROVIDER_DESCRIPTION.providerKey = "grok_build";
    exports.CODEX_PROVIDER_DESCRIPTION.capabilities.providerKey = "grok_build";
  });
  await assertGaps(run, [`${CODEX} and Grok Build (\`@agen-ai/provider-grok-build\`) share the provider key \`grok_build\`.`]);
});

test("rejects an invented login flow even when both declarations name it", async (t) => {
  const { run } = await generator(t, (directory, exports) => {
    if (directory !== "provider-codex") return;
    exports.CODEX_PROVIDER_DESCRIPTION.authentication.harnessLogin = [{ flow: "typo", label: "typo login" }];
    exports.CODEX_PROVIDER_DESCRIPTION.capabilities.authentication.flows = ["typo"];
  });
  const written = await run([]);
  const gaps = written.stderr.split("\n").slice(1, -1);
  assert.equal(written.status, 1);
  assert.equal(gaps.length, 3, written.stderr);
  assert.ok(gaps[0].startsWith(`- ${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.authentication.harnessLogin.0.flow\` is \`"typo"\``), gaps[0]);
  assert.deepEqual(namedRows(gaps[0]), ["Logged-in harness logins"]);
  assert.ok(gaps[1].startsWith(`- ${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities.authentication.flows.0\` breaks`), gaps[1]);
  assert.deepEqual(namedRows(gaps[1]), ["Login flows the provider starts"]);
  assert.ok(gaps[2].startsWith(`- ${CODEX}: \`CODEX_PROVIDER_DESCRIPTION.capabilities\` was rejected by the protocol parser: `), gaps[2]);
  assert.ok(!namedRows(gaps[2]).includes("Login flows the provider starts") && namedRows(gaps[2]).includes("Resume"), gaps[2]);
  assert.equal((await run(["--check"])).stderr, written.stderr);
});

for (const [name, change, gap] of [
  [
    "a description's provider key differs from its capabilities' key",
    (exports) => { exports.CODEX_PROVIDER_DESCRIPTION.capabilities.providerKey = "codex_app_server"; },
    "The provider keys disagree: `CODEX_PROVIDER_DESCRIPTION.providerKey` is `codex`, "
      + "`CODEX_PROVIDER_DESCRIPTION.capabilities.providerKey` is `codex_app_server`, `CODEX_PROVIDER_KEY` is `codex`.",
  ],
  [
    "a description's provider key differs from the root's key export",
    (exports) => { exports.CODEX_PROVIDER_KEY = "openai_codex"; },
    "The provider keys disagree: `CODEX_PROVIDER_DESCRIPTION.providerKey` is `codex`, "
      + "`CODEX_PROVIDER_DESCRIPTION.capabilities.providerKey` is `codex`, `CODEX_PROVIDER_KEY` is `openai_codex`.",
  ],
  [
    "the root exports no provider key",
    (exports) => { delete exports.CODEX_PROVIDER_KEY; },
    "The root entry exports no provider key (`*_PROVIDER_KEY`).",
  ],
  [
    "the root's provider key is not a string",
    (exports) => { exports.CODEX_PROVIDER_KEY = null; },
    "`CODEX_PROVIDER_KEY` is not a string.",
  ],
]) {
  test(`fails when ${name}`, async (t) => {
    const { run } = await generator(t, (directory, exports) => {
      if (directory === "provider-codex") change(exports);
    });
    await assertGaps(run, [`${CODEX}: ${gap}`]);
  });
}

for (const [name, described, declared, disagreement] of [
  ["in another order", ["browser", "device_code"], ["device_code", "browser"],
    "lists `browser`, `device_code`, but `GROK_BUILD_PROVIDER_DESCRIPTION.capabilities.authentication` declares "
      + "`device_code`, `browser`"],
  ["when the capabilities declare none", ["browser"], [],
    "lists `browser`, but `GROK_BUILD_PROVIDER_DESCRIPTION.capabilities.authentication` declares none"],
]) {
  test(`fails when a description's logins name the declared login flows ${name}`, async (t) => {
    const { run } = await generator(t, (directory, exports) => {
      if (directory !== "provider-grok-build") return;
      exports.GROK_BUILD_PROVIDER_DESCRIPTION.authentication.harnessLogin = described.map((flow) => ({ flow, label: flow }));
      exports.GROK_BUILD_PROVIDER_DESCRIPTION.capabilities = capabilities("grok_build", declared);
    });
    await assertGaps(run, ["Grok Build (`@agen-ai/provider-grok-build`): The login flows disagree: "
      + `\`GROK_BUILD_PROVIDER_DESCRIPTION.authentication.harnessLogin\` ${disagreement}.`]);
  });
}
