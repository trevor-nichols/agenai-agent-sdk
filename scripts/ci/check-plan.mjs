import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptName = /^[a-z][a-z0-9:-]*$/u;
const packageName = /^@agen-ai\/[a-z][a-z0-9-]*$/u;
const shardName = /^[a-z][a-z0-9-]*$/u;
const selectorPattern = /^(src|tests)\/\*\.test\.(ts|mjs)$/u;
const filePattern = /^(src|tests)\/[^/.][^/]*\.test\.(ts|mjs)$/u;

function readJson(...parts) {
  return JSON.parse(readFileSync(path.join(repositoryRoot, ...parts), "utf8"));
}

function commandList(script) {
  assert(typeof script === "string" && script !== "", "Missing sequential script");
  return script.split(" && ");
}

function assertNoRootHooks(scripts, name) {
  for (const hook of [`pre${name}`, `post${name}`]) {
    assert(!Object.hasOwn(scripts, hook), `Unsupported root lifecycle hook ${hook} for ${name}`);
  }
}

function rootCommands(scripts, name) {
  assertNoRootHooks(scripts, name);
  return commandList(scripts[name]).map((command) => {
    const [bin, target, ...extra] = command.split(" ");
    assert(bin === "pnpm" && scriptName.test(target) && extra.length === 0
      && Object.hasOwn(scripts, target), `Unsupported sequential command: ${command}`);
    assertNoRootHooks(scripts, target);
    return command;
  });
}

function packageTest(directory, command) {
  assert(typeof command === "string", `Missing test command in ${directory}`);
  const [node, ...args] = command.split(" ");
  const firstSelector = args.findIndex((arg) => selectorPattern.test(arg));
  assert(node === "node" && firstSelector !== -1, `Unsupported test command in ${directory}: ${command}`);
  const launcher = args.slice(0, firstSelector);
  const selectors = args.slice(firstSelector);
  // Only these two launcher shapes admit replacing file operands. All options are carried through.
  const runner = /^(?:--import (?:tsx|\.\/[a-zA-Z0-9_./-]+) )*--test$/u;
  assert(
    (runner.test(launcher.join(" ")) || launcher.join(" ") === "scripts/test.mjs")
      && selectors.every((selector) => selectorPattern.test(selector)),
    `Unsupported test command in ${directory}: ${command}`,
  );
  const files = selectors.flatMap((selector) => {
    const [, dirname, extension] = selector.match(selectorPattern);
    const entries = readdirSync(path.join(repositoryRoot, "packages", directory, dirname), { withFileTypes: true });
    const matches = entries
      .filter((entry) => !entry.name.startsWith(".") && entry.name.endsWith(`.test.${extension}`))
      .map((entry) => {
        assert(entry.isFile(), `Test selection contains a non-file: ${directory}/${dirname}/${entry.name}`);
        return `${dirname}/${entry.name}`;
      })
      .sort();
    assert(matches.length > 0, `Empty test selection in ${directory}: ${selector}`);
    return matches;
  });
  assert(new Set(files).size === files.length, `Overlapping default selectors in ${directory}`);
  return { launcher, files, script: command };
}

export function sequentialSteps() {
  const { scripts } = readJson("package.json");
  const packages = new Map();
  for (const entry of readdirSync(path.join(repositoryRoot, "packages"), { withFileTypes: true })) {
    assert(entry.isDirectory(), `Expected a public package directory: ${entry.name}`);
    const manifest = readJson("packages", entry.name, "package.json");
    assert(packageName.test(manifest.name) && !packages.has(manifest.name), `Invalid or duplicate package: ${manifest.name}`);
    packages.set(manifest.name, { directory: entry.name, manifest });
  }

  const root = rootCommands(scripts, "check");
  for (const command of ["pnpm build", "pnpm test:examples", "pnpm test:unit", "pnpm test:external-consumer"]) {
    assert(root.includes(command), `Missing required sequential command: ${command}`);
  }
  const visited = new Set();
  const steps = root.flatMap((command) => {
    if (command === "pnpm test:examples") {
      return rootCommands(scripts, "test:examples").map((example) => ({ command: example }));
    }
    if (command !== "pnpm test:unit") return [{ command }];

    return commandList(scripts["test:unit"]).map((suite) => {
      const [pnpm, filter, name, test, ...extra] = suite.split(" ");
      assert(pnpm === "pnpm" && filter === "--filter" && test === "test" && extra.length === 0
        && packages.has(name), `Unsupported package test invocation: ${suite}`);
      assert(!visited.has(name), `Duplicate package test invocation: ${name}`);
      visited.add(name);
      const { directory, manifest } = packages.get(name);
      const { scripts: packageScripts } = manifest;
      const hasLifecycleHooks = packageScripts?.pretest !== undefined || packageScripts?.posttest !== undefined;
      return { command: suite, package: name, hasLifecycleHooks, ...packageTest(directory, packageScripts?.test) };
    });
  });
  for (const name of packages.keys()) {
    assert(visited.has(name), `Public package has no sequential test invocation: ${name}`);
  }
  assert(new Set(steps.map(({ command }) => command)).size === steps.length, "Duplicate sequential step");
  return steps;
}

export function checkPlan() {
  const steps = sequentialSteps();
  const byCommand = new Map(steps.map((step, index) => [step.command, { ...step, index }]));
  const manifest = readJson("ci-shards.json");
  assert.deepEqual(Object.keys(manifest).sort(), ["schemaVersion", "shards"], "Unexpected manifest fields");
  assert.equal(manifest.schemaVersion, 1, "Unsupported shard manifest version");
  assert(Array.isArray(manifest.shards) && manifest.shards.length > 0, "Shard list is empty");
  assert(manifest.shards.length <= 256, "GitHub Actions allows at most 256 shards per Node major");
  const shards = new Map();
  const coverage = new Map();

  for (const shard of manifest.shards) {
    assert(typeof shard.id === "string" && shardName.test(shard.id) && !shards.has(shard.id),
      `Invalid or duplicate shard ID: ${shard.id}`);
    const { id } = shard;
    const split = Object.hasOwn(shard, "files");
    assert.deepEqual(Object.keys(shard).sort(), split ? ["files", "id", "step"] : ["id", "steps"],
      `Unexpected shard fields in ${id}`);
    const commands = split ? [shard.step] : shard.steps;
    assert(Array.isArray(commands) && commands.length > 0, `Empty step list in ${id}`);

    let previous = -1;
    const work = commands.map((command) => {
      const step = byCommand.get(command);
      assert(step, `Unknown sequential step in ${id}: ${command}`);
      assert(step.index > previous, `Steps must be unique and in sequential order in ${id}: ${command}`);
      previous = step.index;
      const owned = coverage.get(command);
      if (!split) {
        assert(!owned, `More than one owner for ${command}`);
        coverage.set(command, { whole: true });
        return { command, args: command.split(" ").slice(1) };
      }

      assert(step.package && !step.hasLifecycleHooks, `Cannot split this test invocation: ${command}`);
      assert(!owned?.whole, `More than one owner for ${command}`);
      assert(Array.isArray(shard.files) && shard.files.length > 0, `Empty file selection in ${id}`);
      const coveredFiles = owned?.files ?? new Set();
      const defaultFiles = new Set(step.files);
      const selected = new Set();
      for (const file of shard.files) {
        assert(typeof file === "string" && filePattern.test(file) && defaultFiles.has(file),
          `File outside the default selection in ${id}: ${file}`);
        assert(!coveredFiles.has(file), `Duplicate file for ${command}: ${file}`);
        coveredFiles.add(file);
        selected.add(file);
      }
      coverage.set(command, { files: coveredFiles });
      const files = step.files.filter((file) => selected.has(file));
      return {
        command, args: command.split(" ").slice(1),
        split: { package: step.package, script: step.script, argv: ["node", ...step.launcher, ...files] },
      };
    });
    shards.set(id, work);
  }

  for (const step of steps) {
    const owned = coverage.get(step.command);
    assert(owned, `Missing owner for sequential step: ${step.command}`);
    if (owned.whole) continue;
    const missing = step.files.filter((file) => !owned.files.has(file));
    assert(missing.length === 0, `Missing default files for ${step.command}: ${missing.join(", ")}`);
  }
  return shards;
}
