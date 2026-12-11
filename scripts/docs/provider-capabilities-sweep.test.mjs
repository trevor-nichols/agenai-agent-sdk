// ------------------------------------------------------------------------------------------------
//                provider-capabilities-sweep.test.mjs - Every described field, broken each way the contracts forbid
// ------------------------------------------------------------------------------------------------

import { safeParseAgentCapabilities } from "@agen-ai/agent-protocol";
import assert from "node:assert/strict";
import test from "node:test";

import { decodeTable, expectedDescriptionCells, generator, namedRows } from "./test-support/provider-capability-fixtures.mjs";

// ------------------------------------------------------------------------------------------------
//                Baseline
// ------------------------------------------------------------------------------------------------

/** A description the contracts accept in full, every capability supported so that every detail is read. */
function baseline() {
  const images = () => ({ kind: "supported", sourceKinds: ["local_file"], mediaTypes: ["image/png"], maxImages: 2, maxBytesPerImage: 1024,
    maxTotalBytes: 2048, maxWidthPixels: 100, maxHeightPixels: 100, maxPixelsPerImage: 10000, supportsImageOnly: true });
  const contentReferences = () => ({ kind: "supported", maxReferences: 2, arguments: true,
    textFormats: { prompt: "unrestricted", arguments: "unrestricted" } });
  return {
    providerKey: "codex",
    displayName: "Example",
    harness: { kind: "sdk", sdkPackage: "@example/sdk", command: "example", installation: "Install the example SDK." },
    platforms: ["darwin", "linux"],
    authentication: { apiKey: ["EXAMPLE_API_KEY"], harnessLogin: [{ flow: "browser", label: "example login" }], external: ["EXAMPLE_TOKEN"] },
    recordedRelease: "1.0.0",
    capabilities: {
      protocolVersion: 14,
      providerKey: "codex",
      sessions: { create: true, resume: true, branch: { kind: "through_turn" } },
      turns: {
        interactionModes: ["default", "plan"],
        interrupt: true,
        structuredOutput: { kind: "supported", mechanism: "native", schemaProfile: "agenai.output-schema.v1", scope: "turn",
          maxSchemaBytes: 1024, maxOutputBytes: 1024, resume: false, branch: false },
        steer: { kind: "supported", input: { text: true, images: images(), contentReferences: contentReferences() } },
      },
      requests: {
        approval: { kind: "supported", modes: [{ persistence: "once", scopeKinds: ["exact_action"] }], providerManagedRemembrance: true },
        elicitation: { kind: "supported", fieldKinds: ["text", "boolean"], maxFields: 4, sensitiveFields: false },
      },
      context: {
        usage: { kind: "supported", measurementScopes: ["session"] },
        compaction: { kind: "supported", triggers: ["manual"], sameSessionContinuation: true },
      },
      tokenUsage: { kind: "supported", views: [{ view: { viewId: "example-turn", authority: "authoritative", accounting: "delta",
        countBasis: { modelCalls: "unsupported", turns: "unsupported" }, population: { descendants: "included", auxiliary: "unknown" } },
      scopeKind: "turn", reportedCounters: ["inputTokens", "outputTokens"], attribution: ["unknown"] }] },
      input: { text: true, images: images(), contentReferences: contentReferences() },
      output: { streaming: true, plans: true, fileChanges: "structured", artifactKinds: ["diff"] },
      configuration: { kind: "selectable", fieldKinds: ["single_select"], maxFields: 3 },
      operations: { kind: "supported", operationKinds: ["session_control"], fieldKinds: ["text"], executionModes: ["immediate"],
        maxOperations: 1, maxFieldsPerOperation: 1 },
      managedContent: { kind: "supported", contentKinds: ["skill"], maxEntries: 4 },
      integrations: { kind: "supported", integrationKinds: ["mcp"], maxIntegrations: 1, maxServersPerIntegration: 1,
        maxToolsPerServer: 1, maxResourcesPerServer: 1 },
      environment: { instance: { kind: "read", domains: ["content"] }, session: { kind: "read", domains: ["content"] } },
      collaboration: { kind: "supported", roles: ["delegate"], controlActions: ["inspect"], maxDepth: 2, maxChildrenPerNode: 2, maxActiveNodes: 2 },
      generatedResources: { kind: "supported", resourceKinds: ["image"], maxResourcesPerTurn: 1, maxBytesPerResource: 1024 },
      authentication: { kind: "supported", flows: ["browser"] },
      versionReporting: true,
    },
  };
}

// ------------------------------------------------------------------------------------------------
//                Oracle
// ------------------------------------------------------------------------------------------------

/** The rows each field feeds; a field feeds the rows of every entry it contains or lies within. */
const FIELD_ROWS = Object.freeze({
  "providerKey": ["Provider key"],
  "harness.kind": ["Harness"],
  "harness.command": ["Harness"],
  "harness.sdkPackage": ["Harness"],
  "harness.installation": ["Installation"],
  "platforms": ["Platforms"],
  "authentication.apiKey": ["API-key route"],
  "authentication.harnessLogin": ["Logged-in harness logins"],
  "authentication.external": ["Other harness-documented credentials"],
  "recordedRelease": ["Recorded against"],
  "capabilities.authentication": ["Login flows the provider starts"],
  "capabilities.sessions.resume": ["Resume"],
  "capabilities.sessions.branch": ["Branching"],
  "capabilities.turns.interrupt": ["Interrupt"],
  "capabilities.turns.steer": ["Steering"],
  "capabilities.turns.interactionModes": ["Interaction modes"],
  "capabilities.turns.structuredOutput": ["Structured output"],
  "capabilities.requests.approval.kind": ["Approvals", "Approval remembrance"],
  "capabilities.requests.approval.modes": ["Approvals"],
  "capabilities.requests.approval.providerManagedRemembrance": ["Approval remembrance"],
  "capabilities.requests.elicitation": ["Questions"],
  "capabilities.collaboration": ["Collaboration control actions"],
  "capabilities.tokenUsage": ["Usage views"],
  "capabilities.context.usage": ["Context usage"],
  "capabilities.configuration": ["Configuration"],
  "capabilities.context.compaction": ["Compaction"],
  "capabilities.operations": ["Session operations"],
  "capabilities.input.images": ["Image input"],
  "capabilities.generatedResources": ["Generated resources"],
  "capabilities.integrations": ["Caller-managed integrations"],
  "capabilities.managedContent": ["Managed content"],
  "capabilities.environment": ["Environment observation"],
  "capabilities.versionReporting": ["Version reporting"],
});
const FREE_TEXT = [/^displayName$/u, /^harness\.(?:command|sdkPackage|installation)$/u, /^authentication\.(?:apiKey|external)\.\d+$/u,
  /^authentication\.harnessLogin\.\d+\.label$/u, /^recordedRelease$/u, /^capabilities\.tokenUsage\.views\.\d+\.view\.viewId$/u];
const KEYS = new Set(["providerKey", "capabilities.providerKey"]);
const OPTIONAL = new Set(["harness.command", "harness.sdkPackage", "authentication.external"]);
const ALWAYS_TRUE = new Set(["capabilities.sessions.create", "capabilities.input.text", "capabilities.turns.steer.input.text"]);
const REPEATABLE = new Set(["authentication.apiKey", "authentication.external"]);

const within = (left, right) => left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);

function expectedRows(field) {
  const rows = Object.entries(FIELD_ROWS).filter(([entry]) => within(entry, field)).flatMap(([, entryRows]) => entryRows);
  return [...new Set(field === "capabilities" ? [...rows, "Capability source"] : rows)].sort();
}

// Capabilities the protocol parser rejects give no value to render, so every capability row is empty.
const CAPABILITY_ROWS = expectedRows("capabilities").filter((row) => row !== "Capability source");

const wrongType = (value) => Array.isArray(value) ? {} : typeof value === "object" ? []
  : typeof value === "string" ? 1 : typeof value === "number" ? "1" : String(value);

/** Each mutation: the replacement, whether it applies to this original value, and whether the contracts accept it. */
const MUTATIONS = Object.freeze([
  ["deleted", null, (field, value, item) => !item, (field) => OPTIONAL.has(field)],
  ["null", () => null, () => true, () => false],
  ["false", () => false, () => true, (field, value) => typeof value === "boolean" && !ALWAYS_TRUE.has(field)],
  ["empty string", () => "", () => true, () => false],
  ["wrong type", wrongType, () => true, () => false],
  ["unknown value", () => "bogus-value", (field, value) => typeof value === "string" && !KEYS.has(field) && !FREE_TEXT.some((free) => free.test(field)), () => false],
  ["extra field", (value) => ({ ...value, zzExtra: 1 }), (field, value) => typeof value === "object" && value !== null && !Array.isArray(value), () => false],
  ["hole", (value) => {
    const holed = [value[0], undefined, ...value.slice(1)];
    delete holed[1];
    return holed;
  }, (field, value) => Array.isArray(value) && value.length > 0, () => false],
  ["duplicate", (value) => [...value, value[0]], (field, value) => Array.isArray(value) && value.length > 0, (field) => REPEATABLE.has(field)],
  ...[["padded placeholder", " not exported ", false], ["CR LF", "a\r\nb", false], ["zero-width space", "a\u200bb", false],
    ["variation selector alone", "\uFE0F", false], ["Hangul filler", "\u3164", false], ["lone surrogate", "X\uD800Y", false],
    ["leading space", " x", false], ["trailing space", "x ", false], ["double space", "a  b", false],
    ["noncharacter U+FFFF", "a\uFFFFb", false], ["noncharacter U+FDD0", "x\uFDD0", false], ["plane 1 noncharacter", "x\u{1FFFE}", false],
    ["blank Braille pattern alone", "\u2800", false], ["trailing blank Braille pattern", "x\u2800", false],
    ["placeholder split by a variation selector", "not expor\uFE0Fted", false],
    ["visible character and variation selector", "\u2714\uFE0F", true], ["HTML comment", "<!-- x -->", true], ["pipe", "a|b", true],
    ["URL with query and fragment", "https://example.com/get_it?os=mac&arch=arm64#latest", true], ["www host", "www.example.com", true],
    ["email address", "dev@example.com", true], ["URL in a command", "curl -fsSL https://example.com/install.sh | sh", true],
  ].map(([name, probe, valid]) => [name, () => probe, (field) => FREE_TEXT.some((free) => free.test(field)), () => valid]),
]);

function fieldPaths(value, parent = []) {
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value);
  return entries.flatMap(([key, item]) => {
    const field = [...parent, key];
    return [field, ...(typeof item === "object" && item !== null ? fieldPaths(item, field) : [])];
  });
}

const SWEEP = fieldPaths(baseline()).flatMap((segments) => MUTATIONS.flatMap(([mutation, replace, applies, accepted]) => {
  const field = segments.join(".");
  const original = segments.reduce((node, key) => node[key], baseline());
  const item = /^\d+$/u.test(segments.at(-1));
  if (!applies(field, original, item)) return [];
  return [{ field, segments, mutation, replace, valid: accepted(field, original) }];
}));

/** The text every row a valid mutation can change should show in the Codex column. */
function expectedCodex(description) {
  const { sessions, turns, requests, tokenUsage, versionReporting } = description.capabilities;
  return {
    ...expectedDescriptionCells("CODEX_PROVIDER_DESCRIPTION", description),
    "Resume": sessions.resume ? "supported" : "unsupported",
    "Interrupt": turns.interrupt ? "supported" : "unsupported",
    "Approval remembrance": requests.approval.providerManagedRemembrance ? "kept by the harness" : "none",
    "Usage views": tokenUsage.views.map(({ view }) => `${view.viewId} (${view.authority}, descendants ${view.population.descendants})`).join("; "),
    "Version reporting": versionReporting ? "supported" : "unsupported",
  };
}

// ------------------------------------------------------------------------------------------------
//                Sweep
// ------------------------------------------------------------------------------------------------

test("the sweep's baseline satisfies the protocol and renders without a gap", async (t) => {
  assert.equal(safeParseAgentCapabilities(baseline().capabilities).success, true);
  const { run, read } = await generator(t, (directory, exports) => {
    if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION = baseline();
  });
  assert.equal((await run([])).status, 0);
  assert.equal(decodeTable(await read()).get("Harness")[0], "sdk: package @example/sdk, command example");
  assert.equal((await run(["--check"])).status, 0);
});

test("every described field fails both commands when broken any way its contract forbids", { concurrency: 4 }, async (t) => {
  t.diagnostic(`${SWEEP.length} cases over ${new Set(SWEEP.map(({ field }) => field)).size} fields; `
    + `${SWEEP.filter(({ valid }) => valid).length} expected valid`);
  const reference = await generator(t, (directory, exports) => {
    if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION = baseline();
  });
  assert.equal((await reference.run([])).status, 0);
  const referenceTable = decodeTable(await reference.read());
  await Promise.all(SWEEP.map(({ field, segments, mutation, replace, valid }) => t.test(`${field} ${mutation}`, async (st) => {
    const target = baseline();
    const parent = segments.slice(0, -1).reduce((node, key) => node[key], target);
    if (replace === null) delete parent[segments.at(-1)];
    else parent[segments.at(-1)] = replace(parent[segments.at(-1)]);
    const { run, read } = await generator(st, (directory, exports) => {
      if (directory === "provider-codex") exports.CODEX_PROVIDER_DESCRIPTION = target;
    });
    const written = await run([]);
    if (valid) {
      assert.equal(written.status, 0, written.stderr);
      const table = decodeTable(await read());
      const expected = expectedCodex(target);
      for (const [row, cells] of referenceTable) {
        assert.deepEqual(table.get(row), row in expected ? [expected[row], ...cells.slice(1)] : cells, row);
      }
      assert.equal((await run(["--check"])).status, 0);
      return;
    }
    const [header, ...lines] = written.stderr.split("\n");
    const gaps = lines.slice(0, -1);
    assert.equal(written.status, 1);
    assert.equal(header, "The provider capability matrix has gaps:", written.stderr);
    assert.equal(lines.at(-1), "");
    assert.ok(gaps.length > 0);
    const reported = gaps.map((gap) => {
      assert.ok(gap.startsWith("- Codex (`@agen-ai/provider-codex`): `CODEX_PROVIDER_DESCRIPTION."), gap);
      const reportedField = /`CODEX_PROVIDER_DESCRIPTION\.([^`]+)`/u.exec(gap)[1];
      assert.ok(within(reportedField, field), `${gap} does not name ${field}`);
      return reportedField;
    });
    // An unknown field empties no row itself; a union that rejects the object empties every row it feeds.
    const unknown = gaps.map((gap) => /` has (?:unknown fields|fields the matrix would leave out)/u.test(gap));
    assert.ok(mutation === "extra field" || !unknown.some(Boolean), written.stderr);
    if (unknown.some(Boolean)) assert.match(written.stderr, /zzExtra/u);
    const rejection = gaps.map((gap) => gap.includes("`CODEX_PROVIDER_DESCRIPTION.capabilities` was rejected by the protocol parser: "));
    const declared = target.capabilities;
    const rejected = typeof declared === "object" && declared !== null && !Array.isArray(declared) && !safeParseAgentCapabilities(declared).success;
    assert.ok(rejected || !rejection.some(Boolean), written.stderr);
    const expected = [...new Set([
      ...reported.flatMap((reportedField, index) => unknown[index] || rejection[index] ? [] : expectedRows(reportedField)),
      ...rejected ? CAPABILITY_ROWS : [],
    ])].sort();
    assert.deepEqual([...new Set(gaps.flatMap(namedRows))].sort(), expected, written.stderr);
    assert.ok((await read()).endsWith(`${gaps.at(-1)}\n`));
    const checked = await run(["--check"]);
    assert.equal(checked.status, 1);
    assert.equal(checked.stderr, written.stderr);
  })));
});
