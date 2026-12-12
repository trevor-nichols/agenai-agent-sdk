import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./completion.mjs", import.meta.url));
const tree = "a".repeat(40);
const wrongTree = "b".repeat(40);
const env = {
  ...process.env, GITHUB_RUN_ID: "854", GITHUB_RUN_ATTEMPT: "2", NODE_MAJOR: "22",
  EXPECTED_TREE: tree, EXPECTED_SHARDS: '["core","examples"]', DISCOVERY_RESULT: "success", MATRIX_RESULT: "success",
};

async function scratch(t) {
  const root = await mkdtemp(path.join(tmpdir(), "sdk-completion-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function row(shard, overrides = {}) {
  return { run: "854", attempt: "2", major: "22", shard, tree, ...overrides };
}

async function aggregate(t, records, overrides = {}) {
  const root = await scratch(t);
  for (const record of records) {
    const artifact = path.join(root, `sdk-check-${record.run}-${record.attempt}-${record.major}-${record.shard}`);
    await mkdir(artifact);
    await writeFile(path.join(artifact, "completion.json"), JSON.stringify(record));
  }
  const result = spawnSync(process.execPath, [script, "verify", root], {
    encoding: "utf8", env: { ...env, ...overrides },
  });
  assert.ifError(result.error);
  return result;
}

test("accepts every shard from the current attempt and the discovery tree", async (t) => {
  const result = await aggregate(t, [row("examples"), row("core")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `Node 22: verified 2 shard records for tree ${tree}.\n`);
});

for (const [label, records, overrides, error] of [
  ["green matrix with a missing child", [row("core")], {}, /Missing Node 22 shard records: examples/u],
  ["skipped check without its record", [], { EXPECTED_SHARDS: '["core"]' }, /Missing Node 22 shard records: core/u],
  ["one wrong tree", [row("core"), row("examples", { tree: wrongTree })], {}, /Invalid completion record/u],
  ["all records share the wrong tree", [row("core", { tree: wrongTree }), row("examples", { tree: wrongTree })], {}, /Invalid completion record/u],
  ["one-shard matrix with the wrong tree", [row("core", { tree: wrongTree })], { EXPECTED_SHARDS: '["core"]' }, /Invalid completion record/u],
  ["mixed attempts", [row("core"), row("examples", { attempt: "1" })], {}, /Invalid completion record/u],
  ["failed shard", [row("core"), row("examples")], { MATRIX_RESULT: "failure" }, /Node 22 matrix did not succeed/u],
  ["cancelled shard", [row("core"), row("examples")], { MATRIX_RESULT: "cancelled" }, /Node 22 matrix did not succeed/u],
  ["failed discovery", [row("core"), row("examples")], { DISCOVERY_RESULT: "failure" }, /Shard discovery did not succeed/u],
  ["unexpected shard", [row("core"), row("examples"), row("other")], {}, /Unexpected or duplicate shard: other/u],
  ["wrong run", [row("core"), row("examples", { run: "853" })], {}, /Invalid completion record/u],
  ["wrong major", [row("core"), row("examples", { major: "24" })], {}, /Invalid completion record/u],
]) {
  test(`rejects ${label}`, async (t) => {
    const result = await aggregate(t, records, overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  });
}

test("only the major with the bad shard fails", async (t) => {
  const [n22, n24] = await Promise.all([
    aggregate(t, [row("core"), row("examples", { tree: wrongTree })]),
    aggregate(t, [row("core", { major: "24" }), row("examples", { major: "24" })], { NODE_MAJOR: "24" }),
  ]);
  assert.equal(n22.status, 1);
  assert.match(n22.stderr, /Invalid completion record.*22-examples/u);
  assert.equal(n24.status, 0, n24.stderr);
  assert.equal(n24.stdout, `Node 24: verified 2 shard records for tree ${tree}.\n`);
});

test("writes the worker's own checkout tree with the run, attempt, major and shard", async (t) => {
  const root = await scratch(t);
  const git = (...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "-q");
  git("-c", "user.name=SDK CI", "-c", "user.email=ci@example.invalid", "commit", "-qm", "fixture", "--allow-empty");
  const output = path.join(root, "completion.json");
  const major = process.versions.node.split(".")[0];
  const result = spawnSync(process.execPath, [script, "write", output], {
    cwd: root, encoding: "utf8", env: { ...env, HOME: root, NODE_MAJOR: major, SHARD_ID: "core" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), row("core", { major, tree: git("rev-parse", "HEAD^{tree}") }));
});
