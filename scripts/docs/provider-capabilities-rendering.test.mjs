// ------------------------------------------------------------------------------------------------
//                provider-capabilities-rendering.test.mjs - Written cells decoded back to the exact provider text
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { decodeTable, expectedDescriptionCells, generator } from "./test-support/provider-capability-fixtures.mjs";

const PACKAGES = ["@agen-ai/provider-codex", "@agen-ai/provider-grok-build", "@agen-ai/provider-opencode",
  "@agen-ai/provider-cursor", "@agen-ai/provider-claude-code"];

test("the committed matrix decodes to each description's own text, with six cells in every row", async () => {
  const table = decodeTable(await readFile(new URL("../../docs/provider-capabilities.md", import.meta.url), "utf8"));
  assert.deepEqual(table.get("Feature"), ["Codex", "Grok Build", "OpenCode", "Cursor", "Claude Code"]);
  for (const [index, packageName] of PACKAGES.entries()) {
    const [name, description] = Object.entries(await import(packageName)).find(([key]) => key.endsWith("_PROVIDER_DESCRIPTION"));
    assert.equal(table.get("Package")[index], packageName);
    for (const [row, expected] of Object.entries(expectedDescriptionCells(name, description))) {
      assert.equal(table.get(row)[index], expected, `${packageName} ${row}`);
    }
    const { authentication } = description.capabilities;
    assert.equal(table.get("Login flows the provider starts")[index],
      authentication.kind === "supported" ? authentication.flows.join(", ") : authentication.kind);
  }
});

const PROBES = ["a\\|b", "a`b", "``x``", "a\\b", "a|b", "<!-- x -->", "#1", "~x~", "-x", "https://example.com/a_b",
  "snake_case", "Ünïcødé 日本語", "e\u0301", "\u2714\uFE0F", "*a* _b_ [c](d) &amp; !",
  "Install from https://example.com/get_it?os=mac&arch=arm64#latest.", "www.example.com", "See WWW.Example.com or (www.example.org)",
  "_www.example.com", "dev@example.com", "mailto:dev@example.com", "curl -fsSL https://example.com/install.sh | sh"];
const TARGETS = [
  ["harness.command", (description, probe) => { description.harness.command = probe; }],
  ["harness.installation", (description, probe) => { description.harness.installation = probe; }],
  ["authentication.harnessLogin.0.label", (description, probe) => { description.authentication.harnessLogin[0].label = probe; }],
];

test("provider text renders literally: each written cell decodes to exactly the text it was given", { concurrency: 4 }, async (t) => {
  const reference = await generator(t);
  assert.equal((await reference.run([])).status, 0);
  const baseline = decodeTable(await reference.read());
  await Promise.all(TARGETS.flatMap(([field, apply]) => PROBES.map((probe) => t.test(`${field} ${JSON.stringify(probe)}`, async (st) => {
    let mutated;
    const { run, read } = await generator(st, (directory, exports) => {
      if (directory !== "provider-codex") return;
      apply(exports.CODEX_PROVIDER_DESCRIPTION, probe);
      mutated = structuredClone(exports.CODEX_PROVIDER_DESCRIPTION);
    });
    const written = await run([]);
    assert.equal(written.status, 0, written.stderr);
    const table = decodeTable(await read());
    const expected = expectedDescriptionCells("CODEX_PROVIDER_DESCRIPTION", mutated);
    for (const [row, cells] of baseline) {
      assert.deepEqual(table.get(row), row in expected ? [expected[row], ...cells.slice(1)] : cells, row);
    }
    assert.equal((await run(["--check"])).status, 0);
  }))));
});
