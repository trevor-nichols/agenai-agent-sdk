// ------------------------------------------------------------------------------------------------
//                proof.mjs - Packed agent-host example run from tarballs alone - Dependencies: Node
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { packedOverridesSource } from "../dependency-baseline.mjs";

const OFFLINE_GUARD = "scripts/architecture/agent-sdk-consumers/agent-host/offline-guard.mjs";
const COPIED_EXTENSIONS = new Set([".cjs", ".js", ".json", ".mjs", ".mts", ".ts"]);

/** Example sources without their own tests; recorded peers and fixtures travel with the example. */
async function exampleFiles(root) {
  const files = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), "Packed agent-host examples must be physical files.");
    if (!entry.isFile() || !COPIED_EXTENSIONS.has(path.extname(entry.name)) || /\.test\.[cm]?[jt]s$/u.test(entry.name)) continue;
    const relative = path.relative(root, path.join(entry.parentPath, entry.name));
    if (relative.split(path.sep).includes("tests")) continue;
    files.push(relative);
  }
  return files.sort();
}

/**
 * Installs only the named packed tarballs into a project outside the workspace, typechecks the copied example
 * strictly, runs it offline under Node's permission model and compares its one JSON report. Provider milestones
 * call this once with their provider package and scripted harness peer.
 */
export async function runAgentHostConsumer({
  repoRoot, tempRoot, artifacts, run, packages, example, expectedReport, expectedLines,
  allowChildProcess = false, additionalDependencies = {}, skipLibCheck = false,
}) {
  assert.ok(packages.includes("@agen-ai/agent-host"), "The agent-host consumer installs @agen-ai/agent-host.");
  const consumerRoot = path.join(tempRoot, `${example.name}-consumer`);
  const sourceRoot = path.join(consumerRoot, "src");
  const exampleRoot = path.join(repoRoot, example.directory);
  await mkdir(sourceRoot, { recursive: true });

  const dependencies = Object.fromEntries(packages.map((name) => {
    const artifact = artifacts.find((candidate) => candidate.manifest.name === name);
    assert.ok(artifact, `No packed tarball exists for ${name}.`);
    return [name, `file:${artifact.tarballPath}`];
  }));
  await writeFile(path.join(consumerRoot, "package.json"), JSON.stringify({
    name: `agent-sdk-${example.name}-proof`, version: "1.0.0", private: true, type: "module",
    packageManager: "pnpm@11.7.0", engines: { node: ">=22.0.0" },
    dependencies: { ...dependencies, ...additionalDependencies }, devDependencies: { "@types/node": "24.10.1", typescript: "5.9.3" },
  }, null, 2) + "\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    target: "ES2022", lib: ["ES2024", "DOM"], module: "NodeNext", moduleResolution: "NodeNext", outDir: "dist", rootDir: "src",
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck, types: ["node"],
  }, include: ["src/**/*.ts"] }, null, 2) + "\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, "pnpm-workspace.yaml"), "packages: []\n\nautoInstallPeers: false\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, ".pnpmfile.cjs"), packedOverridesSource(dependencies), { flag: "wx" });
  await copyFile(path.join(repoRoot, OFFLINE_GUARD), path.join(consumerRoot, "offline-guard.mjs"));
  const files = await exampleFiles(exampleRoot);
  assert.ok(files.includes(example.entry), `The example entry ${example.entry} is missing.`);
  for (const file of files) {
    await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true });
    await copyFile(path.join(exampleRoot, file), path.join(sourceRoot, file));
  }

  await run("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], { cwd: consumerRoot });
  const installed = await readdir(path.join(consumerRoot, "node_modules/.pnpm"));
  assert.deepEqual(installed.filter((name) => name.startsWith("@agenai+")), [],
    `Private AgenAI packages must be absent from the ${example.name} proof.`);
  const resolver = createRequire(path.join(consumerRoot, "package.json"));
  for (const { manifest } of artifacts) {
    if (packages.includes(manifest.name)) continue;
    assert.throws(() => resolver.resolve(`${manifest.name}/package.json`), { code: "MODULE_NOT_FOUND" },
      `${manifest.name} must not be installed for the ${example.name} proof.`);
  }
  await run("pnpm", ["exec", "tsc", "--project", "tsconfig.json"], { cwd: consumerRoot });

  const temporary = [tmpdir(), await realpath(tmpdir())];
  const permission = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
  const execution = await run(process.execPath, [
    permission, `--allow-fs-read=${await realpath(consumerRoot)}`,
    ...(allowChildProcess ? ["--allow-child-process"] : []),
    ...temporary.flatMap((directory) => [`--allow-fs-read=${directory}`, `--allow-fs-write=${directory}`]),
    "--import", "./offline-guard.mjs", path.join("dist", example.entry.replace(/\.ts$/u, ".js")),
  ], { cwd: consumerRoot, timeoutMs: 60_000 });
  const lines = execution.stdout.trim().split("\n");
  let report;
  if (expectedLines) {
    assert.deepEqual(lines, expectedLines);
    report = example.name;
  } else {
    assert.equal(lines.length, 1, `The ${example.name} example must print exactly one JSON report.`);
    const value = JSON.parse(lines[0]);
    assert.deepEqual(value, expectedReport);
    report = value.example;
  }
  for (const line of lines) process.stdout.write(`${line}\n`);

  return {
    proof: `packed-${example.name}`,
    scope: "installed tarballs only; offline; Node Permission Model limited to the consumer and temporary directories"
      + (allowChildProcess ? "; one scripted harness executable" : ""),
    packages,
    report,
    files: await Promise.all([...files.map((file) => path.join(example.directory, file)), OFFLINE_GUARD,
      "scripts/architecture/agent-sdk-consumers/agent-host/proof.mjs"].map(async (file) => ({
      path: file.split(path.sep).join("/"),
      sha256: createHash("sha256").update(await readFile(path.join(repoRoot, file))).digest("hex"),
    }))),
  };
}
