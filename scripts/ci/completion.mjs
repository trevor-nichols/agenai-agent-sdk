import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const [command, directory, ...extra] = process.argv.slice(2);
const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, NODE_MAJOR: major, SHARD_ID: shard,
  EXPECTED_TREE: tree, EXPECTED_SHARDS: expected, DISCOVERY_RESULT: discovery, MATRIX_RESULT: matrix } = process.env;
assert(directory && extra.length === 0 && ["write", "verify"].includes(command),
  "Usage: completion.mjs <write | verify> <path>");

const positiveInteger = /^[1-9][0-9]*$/u;
const shardId = /^[a-z][a-z0-9-]*$/u;
assert(positiveInteger.test(run) && positiveInteger.test(attempt) && ["22", "24"].includes(major),
  "Invalid run, attempt or Node major");
const isTree = (value) => /^[a-f0-9]{40}$/u.test(value);

if (command === "write") {
  assert.equal(process.versions.node.split(".")[0], major, "Unexpected worker Node major");
  assert(typeof shard === "string" && shardId.test(shard), "Invalid shard ID");
  const checkoutTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  assert(isTree(checkoutTree), "Invalid checkout tree");
  writeFileSync(directory, JSON.stringify({ run, attempt, major, shard, tree: checkoutTree }) + "\n", { flag: "wx" });
} else {
  assert.equal(discovery, "success", "Shard discovery did not succeed");
  assert.equal(matrix, "success", `Node ${major} matrix did not succeed`);
  assert(isTree(tree), "Invalid discovery tree");
  const shards = JSON.parse(expected);
  assert(Array.isArray(shards) && shards.length > 0 && shards.every((id) => typeof id === "string" && shardId.test(id))
    && new Set(shards).size === shards.length, "Invalid discovery shard list");

  const missing = new Set(shards);
  for (const artifact of readdirSync(directory, { withFileTypes: true })) {
    assert(artifact.isDirectory(), `Expected an artifact directory: ${artifact.name}`);
    const artifactPath = path.join(directory, artifact.name);
    assert.deepEqual(readdirSync(artifactPath), ["completion.json"], `Unexpected artifact contents: ${artifact.name}`);
    const record = JSON.parse(readFileSync(path.join(artifactPath, "completion.json"), "utf8"));
    assert.deepEqual(record, { run, attempt, major, shard: record.shard, tree }, `Invalid completion record: ${artifact.name}`);
    assert(missing.delete(record.shard), `Unexpected or duplicate shard: ${record.shard}`);
    assert.equal(artifact.name, `sdk-check-${run}-${attempt}-${major}-${record.shard}`, "Completion artifact name differs from its record");
  }

  assert.equal(missing.size, 0, `Missing Node ${major} shard records: ${[...missing].join(", ")}`);
  process.stdout.write(`Node ${major}: verified ${shards.length} shard records for tree ${tree}.\n`);
}
