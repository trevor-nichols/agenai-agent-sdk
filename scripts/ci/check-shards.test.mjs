import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const suite = "pnpm --filter @agen-ai/bridge test";
const launcher = "node --import ./tests/support/isolatedHome.mjs --import tsx --test tests/*.test.ts tests/*.test.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "sdk-shard-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scriptDir = path.join(root, "scripts/ci");
  await mkdir(scriptDir, { recursive: true });
  for (const script of ["check-plan.mjs", "check-shards.mjs", "run-check-step.mjs"]) {
    await cp(new URL(script, import.meta.url), path.join(scriptDir, script));
  }
  const write = (name, content) => writeFile(path.join(root, name), JSON.stringify(content));
  const addPackage = async (directory, command) => {
    await mkdir(path.join(root, "packages", directory, "tests"), { recursive: true });
    await write(`packages/${directory}/package.json`, { name: `@agen-ai/${directory}`, scripts: { test: command } });
  };
  await addPackage("bridge", launcher);
  for (const filename of ["bridge.test.ts", "isolated.test.mjs"]) {
    await writeFile(path.join(root, "packages/bridge/tests", filename), "");
  }
  await write("package.json", { scripts: {
    check: "pnpm build && pnpm test:examples && pnpm test:unit && pnpm test:external-consumer",
    build: "node build.mjs",
    "test:examples": "pnpm typecheck:examples && pnpm examples:bridge",
    "typecheck:examples": "tsc --noEmit",
    "examples:bridge": "node examples/bridge.mjs",
    "test:unit": suite,
    "test:external-consumer": "node consumer.mjs",
  } });
  const manifest = { schemaVersion: 1, shards: [
    { id: "setup", steps: ["pnpm build", "pnpm typecheck:examples", "pnpm examples:bridge", "pnpm test:external-consumer"] },
    { id: "bridge-ts", step: suite, files: ["tests/bridge.test.ts"] },
    { id: "bridge-mjs", step: suite, files: ["tests/isolated.test.mjs"] },
  ] };
  const save = () => write("ci-shards.json", manifest);
  await save();
  const check = (args, env = process.env) => {
    const result = spawnSync(process.execPath, [path.join(scriptDir, "check-shards.mjs"), ...args], {
      cwd: root, env, encoding: "utf8",
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, manifest, save, check, addPackage };
}

test("lists the manifest and expands the sequential commands independently", async (t) => {
  const { check } = await fixture(t);
  const list = check(["--list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), ["setup", "bridge-ts", "bridge-mjs"]);

  const steps = check(["--steps"]);
  assert.equal(steps.status, 0, steps.stderr);
  assert.equal(steps.stdout, [
    "pnpm build", "pnpm typecheck:examples", "pnpm examples:bridge", suite, "pnpm test:external-consumer", "",
  ].join("\n"));
});

test("records the start and exit of each reached logical step", async (t) => {
  const { root, check } = await fixture(t);
  await writeFile(path.join(root, "pnpm"), '#!/bin/sh\nif [ "$1" = typecheck:examples ]; then exit 7; fi\n', { mode: 0o755 });
  const result = check(["--run", "setup"], { ...process.env, PATH: `${root}:${process.env.PATH}` });
  assert.equal(result.status, 7, result.stderr);
  const events = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line.slice("[check:shard] ".length)));
  assert.deepEqual(events.map(({ step, event, exit }) => [step, event, exit]), [
    ["pnpm build", "start", undefined],
    ["pnpm build", "finish", 0],
    ["pnpm typecheck:examples", "start", undefined],
    ["pnpm typecheck:examples", "finish", 7],
  ]);
  for (const [start, finish] of [[events[0], events[1]], [events[2], events[3]]]) {
    assert.equal(start.startedAt, finish.startedAt);
    assert(Number.isFinite(Date.parse(finish.finishedAt)));
    assert(Date.parse(start.startedAt) <= Date.parse(finish.finishedAt));
  }
});

for (const command of ["pnpm examples:bridge", "pnpm test:external-consumer"]) {
  test(`rejects missing ownership for ${command}`, async (t) => {
    const { manifest, save, check } = await fixture(t);
    manifest.shards[0].steps = manifest.shards[0].steps.filter((step) => step !== command);
    await save();
    const result = check(["--list"]);
    assert.equal(result.status, 1);
    assert(result.stderr.includes(`Missing owner for sequential step: ${command}`));
  });
}

test("rejects a new matching .mjs file omitted by a split suite", async (t) => {
  const { root, check } = await fixture(t);
  await writeFile(path.join(root, "packages/bridge/tests/added.test.mjs"), "");
  const result = check(["--list"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing default files for .*: tests\/added\.test\.mjs/u);
});

test("rejects a new package absent from the sequential test inventory", async (t) => {
  const { addPackage, check } = await fixture(t);
  await addPackage("added", "node --test tests/*.test.mjs");
  const result = check(["--list"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Public package has no sequential test invocation: @agen-ai\/added/u);
});

test("rejects a file assigned to two shards", async (t) => {
  const { manifest, save, check } = await fixture(t);
  manifest.shards[2].files.push("tests/bridge.test.ts");
  await save();
  const result = check(["--list"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Duplicate file for .*: tests\/bridge\.test\.ts/u);
});

test("rejects a command override on a split shard", async (t) => {
  const { manifest, save, check } = await fixture(t);
  manifest.shards[1].command = "node --test tests/bridge.test.ts";
  await save();
  const result = check(["--list"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unexpected shard fields in bridge-ts/u);
});

test("rejects empty and unsupported package selections", async (t) => {
  const { root, check, addPackage } = await fixture(t);
  await rm(path.join(root, "packages/bridge/tests/isolated.test.mjs"));
  const empty = check(["--list"]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Empty test selection in bridge: tests\/\*\.test\.mjs/u);
  await addPackage("bridge", "node --test $(find tests -name '*.mjs')");
  const unsupported = check(["--list"]);
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /Unsupported test command in bridge/u);
});

for (const [hook, script] of [
  ["precheck", "check"],
  ["posttest:unit", "test:unit"],
  ["pretest:examples", "test:examples"],
  ["postexamples:bridge", "examples:bridge"],
  ["pretest:external-consumer", "test:external-consumer"],
]) {
  test(`refuses unaccounted root hook ${hook}`, async (t) => {
    const { root, check } = await fixture(t);
    const manifestPath = path.join(root, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.scripts[hook] = "node hook.mjs";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const result = check(["--list"]);
    assert.equal(result.status, 1);
    assert(result.stderr.includes(`Unsupported root lifecycle hook ${hook} for ${script}`));
  });
}

test("discovery refuses 257 shards for one Node matrix", async (t) => {
  const { manifest, save, check } = await fixture(t);
  manifest.shards = Array.from({ length: 257 }, (_, index) => ({
    ...manifest.shards[0], id: `shard-${index}`,
  }));
  await save();
  const result = check(["--list"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GitHub Actions allows at most 256 shards per Node major/u);
});
