import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./compare-outcomes.mjs", import.meta.url));
const base = { step: "@agen-ai/bridge", file: "tests/bridge.test.ts", name: ["session", "readiness"], outcome: "pass" };
const skipped = { ...base, name: ["other session", "readiness"], outcome: "skip" };

async function compare(t, sequential, parallel) {
  const root = await mkdtemp(path.join(tmpdir(), "sdk-outcomes-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const before = path.join(root, "before.json");
  const after = path.join(root, "after.json");
  await Promise.all([writeFile(before, JSON.stringify(sequential)), writeFile(after, JSON.stringify(parallel))]);
  const result = spawnSync(process.execPath, [script, before, after], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

test("matches reordered pass and skip records and preserves duplicates", async (t) => {
  const result = await compare(t, [base, base, skipped], [skipped, base, base]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Matched 2 outcome identities, including multiplicities.\n");
});

for (const [label, different, key] of [
  ["package", { ...base, step: "@agen-ai/other" }, "@agen-ai/other"],
  ["file", { ...base, file: "tests/other.test.ts" }, "tests/other.test.ts"],
  ["full nested name", { ...base, name: ["other session", "readiness"] }, '"other session","readiness"'],
  ["outcome", { ...base, outcome: "skip" }, '"skip"'],
]) {
  test(`rejects a different ${label} with the same record count`, async (t) => {
    const result = await compare(t, [base, skipped], [different, skipped]);
    assert.equal(result.status, 1);
    assert(result.stderr.includes(key));
    assert.match(result.stderr, /sequential=1 parallel=0/u);
    assert.match(result.stderr, /sequential=0 parallel=1/u);
  });
}

test("rejects altered multiplicities even when the set and total count agree", async (t) => {
  const result = await compare(t, [base, base, skipped], [base, skipped, skipped]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /"pass"\]: sequential=2 parallel=1/u);
  assert.match(result.stderr, /"skip"\]: sequential=1 parallel=2/u);
});
