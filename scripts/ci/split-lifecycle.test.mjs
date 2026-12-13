import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const exportRoot = fileURLToPath(new URL("../../", import.meta.url));

async function temporaryDirectory(t) {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "sdk-lifecycle-test-")));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  return scratch;
}

function pnpmEnvironment() {
  const env = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    COREPACK_ENABLE_NETWORK: "0",
    NPM_CONFIG_USERCONFIG: "/dev/null",
    NPM_CONFIG_GLOBALCONFIG: "/dev/null",
    npm_config_offline: "true",
    SDK_LIFECYCLE_TEST_MARKER: "kept",
  };
  for (const key of ["COREPACK_HOME", "PNPM_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function pnpm(root, env, ...args) {
  const result = spawnSync("pnpm", args, { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

async function compareLaunches(t, root, packageName, packageDirectory, shardId) {
  const scratch = await temporaryDirectory(t);
  const preload = path.join(scratch, "record.mjs");
  const output = path.join(scratch, "launches");
  await mkdir(output);
  await writeFile(preload, `
import { writeFileSync } from "node:fs";
import path from "node:path";
if (process.cwd() === ${JSON.stringify(packageDirectory)}) {
  const name = path.basename(process.argv[1]) + ".json";
  writeFileSync(path.join(${JSON.stringify(output)}, name), JSON.stringify({
    argv: process.argv, execArgv: process.execArgv, cwd: process.cwd(), env: process.env,
  }), { flag: "wx" });
  process.exit(0);
}
`);
  // Start both commands with the same inputs. The preload records the complete resulting environment.
  const env = { ...pnpmEnvironment(), NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  const run = async (...args) => {
    pnpm(root, env, ...args);
    const files = (await readdir(output)).sort();
    return Promise.all(files.map(async (file) => {
      const target = path.join(output, file);
      const entry = JSON.parse(await readFile(target, "utf8"));
      await rm(target);
      return entry;
    }));
  };
  const sequential = await run("--filter", packageName, "test");
  const parallel = await run("check:shard", shardId);

  for (const launch of [...sequential, ...parallel]) {
    assert.equal(launch.cwd, packageDirectory);
    assert.equal(launch.env.npm_lifecycle_event, "test");
    assert.equal(launch.env.npm_command, "run-script");
    assert.equal(launch.env.npm_package_name, packageName);
  }
  return { sequential, parallel };
}

test("a file shard preserves the real pnpm package test lifecycle", async (t) => {
  const { shards } = JSON.parse(await readFile(path.join(exportRoot, "ci-shards.json"), "utf8"));
  const packageName = "@agen-ai/provider-claude-code";
  const shard = shards.find(({ step }) => step === `pnpm --filter ${packageName} test`);
  assert(shard, "Expected a file shard for the supervisor");
  const packageDirectory = path.join(exportRoot, "packages/provider-claude-code");
  const { sequential, parallel } = await compareLaunches(t, exportRoot, packageName, packageDirectory, shard.id);
  assert.equal(sequential.length, 1);
  assert.equal(parallel.length, 1);
  const [node, script, ...defaultFiles] = sequential[0].argv;
  assert.equal(script, path.join(packageDirectory, "scripts/test.mjs"));
  const selected = new Set(shard.files);
  assert.deepEqual(parallel[0], { ...sequential[0], argv: [node, script, ...defaultFiles.filter((file) => selected.has(file))] });
  assert.equal(parallel[0].argv.length, 2 + selected.size);
});

test("a Node runner file shard preserves both preloads, their order and test mode", async (t) => {
  const root = await temporaryDirectory(t);
  const packageName = "@agen-ai/bridge";
  const packageDirectory = path.join(root, "packages/bridge");
  const scripts = path.join(root, "scripts/ci");
  await mkdir(scripts, { recursive: true });
  await mkdir(path.join(packageDirectory, "tests/support"), { recursive: true });
  for (const script of ["check-plan.mjs", "check-shards.mjs", "run-check-step.mjs"]) {
    await cp(new URL(script, import.meta.url), path.join(scripts, script));
  }

  const { packageManager, scripts: publicScripts } = JSON.parse(await readFile(path.join(exportRoot, "package.json"), "utf8"));
  const suite = `pnpm --filter ${packageName} test`;
  const preloads = ["--import", "./tests/support/first.mjs", "--import", "./tests/support/second.mjs"];
  await writeFile(path.join(root, "package.json"), JSON.stringify({ packageManager, scripts: {
    check: "pnpm build && pnpm test:examples && pnpm test:unit && pnpm test:external-consumer",
    "check:shard": publicScripts["check:shard"],
    build: "node build.mjs",
    "test:examples": "pnpm example",
    example: "node example.mjs",
    "test:unit": suite,
    "test:external-consumer": "node consumer.mjs",
  } }));
  await writeFile(path.join(packageDirectory, "package.json"), JSON.stringify({ name: packageName, scripts: {
    test: ["node", ...preloads, "--test", "tests/*.test.ts", "tests/*.test.mjs"].join(" "),
  } }));
  for (const file of ["tests/bridge.test.ts", "tests/isolation.test.mjs", preloads[1], preloads[3]]) {
    await writeFile(path.join(packageDirectory, file), "");
  }
  await writeFile(path.join(root, "ci-shards.json"), JSON.stringify({ schemaVersion: 1, shards: [
    { id: "root", steps: ["pnpm build", "pnpm example", "pnpm test:external-consumer"] },
    { id: "bridge-ts", step: suite, files: ["tests/bridge.test.ts"] },
    { id: "bridge-mjs", step: suite, files: ["tests/isolation.test.mjs"] },
  ] }));
  await writeFile(path.join(root, "pnpm-workspace.yaml"), 'packages: ["packages/*"]\n');
  await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/bridge: {}\n");
  pnpm(root, pnpmEnvironment(), "install", "--offline", "--frozen-lockfile", "--ignore-scripts");

  const { sequential, parallel } = await compareLaunches(t, root, packageName, packageDirectory, "bridge-mjs");
  const selected = ({ argv }) => path.relative(packageDirectory, argv[1]);
  assert.deepEqual(sequential.map(selected), ["tests/bridge.test.ts", "tests/isolation.test.mjs"]);
  assert.deepEqual(parallel.map(selected), ["tests/isolation.test.mjs"]);
  // The selected file moves from worker 2 to worker 1 when it runs alone.
  const withoutWorkerId = (launch) => {
    const env = { ...launch.env };
    delete env.NODE_TEST_WORKER_ID;
    return { ...launch, env };
  };
  assert.deepEqual(withoutWorkerId(parallel[0]), withoutWorkerId(sequential[1]));
  // Node starts one test child for each file and carries the CLI preloads into that process.
  assert.match(parallel[0].env.NODE_TEST_CONTEXT, /^child/u);
  assert.deepEqual(parallel[0].execArgv.slice(-preloads.length), preloads);
});
