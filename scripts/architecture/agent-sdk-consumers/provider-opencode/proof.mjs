// ------------------------------------------------------------------------------------------------
//                proof.mjs - Packed OpenCode provider run from tarballs alone - Dependencies: Node
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { packedOverridesSource } from "../dependency-baseline.mjs";

const DIRECTORY = "scripts/architecture/agent-sdk-consumers/provider-opencode";

export const OPENCODE_CONSUMER_PACKAGES = Object.freeze([
  "@agen-ai/validation",
  "@agen-ai/agent-protocol",
  "@agen-ai/agent-runtime",
  "@agen-ai/provider-kit",
  "@agen-ai/agent-host",
  "@agen-ai/provider-opencode",
]);

/** Exactly what the consumer prints: the recorded OpenCode 2.2.5 turns, spawned and attached. */
export const EXPECTED_OPENCODE_CONSUMER_LINES = Object.freeze([
  "provider-opencode: command_execution completed",
  "provider-opencode: file_change src/math.ts",
  "provider-opencode: approval options=once,always,reject answered=always",
  "provider-opencode: plan steps=5",
  "provider-opencode: collaboration.updated nodes=1",
  "provider-opencode: usage observed descendants=included",
  "provider-opencode: attach ok",
  "provider-opencode: ok",
]);

/** The guard itself: a loopback answer that redirects is refused, never followed. */
async function assertGuardRefusesRedirects(consumerRoot, run) {
  // A followed redirect would land on `/landing`, which answers 200.
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/landing" ? 200 : 307, request.url === "/landing" ? {} : { location: "/landing" });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const probe = `fetch("http://127.0.0.1:${server.address().port}/").then(() => process.exit(1), () => console.log("redirect refused"));`;
    const result = await run(process.execPath, ["--import", "./offline-guard.mjs", "--input-type=module", "-e", probe], { cwd: consumerRoot });
    assert.equal(result.stdout.trim(), "redirect refused");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** No private AgenAI package and no OpenCode SDK: the provider speaks HTTP to `opencode serve`. */
async function assertNoForbiddenPackages(consumerRoot) {
  const store = await readdir(path.join(consumerRoot, "node_modules", ".pnpm"));
  const forbidden = store.filter((entry) => entry.startsWith("@agenai+") || entry.startsWith("@opencode+") || entry.startsWith("@opencode-ai+"));
  assert.deepEqual(forbidden, [], "The OpenCode consumer must install no @agenai/* or @opencode/* package.");
}

/**
 * Installs only the SDK's packed tarballs into a project outside the workspace, typechecks the consumer strictly and
 * runs it under Node's permission model, with the network limited to loopback, against the scripted `opencode serve`
 * from `@agen-ai/provider-opencode/testing`.
 */
export async function runOpenCodeProviderConsumer({ repoRoot, tempRoot, artifacts, run }) {
  const consumerRoot = path.join(tempRoot, "provider-opencode-consumer");
  const sourceRoot = path.join(consumerRoot, "src");
  await mkdir(sourceRoot, { recursive: true });
  const dependencies = Object.fromEntries(OPENCODE_CONSUMER_PACKAGES.map((name) => {
    const artifact = artifacts.find((candidate) => candidate.manifest.name === name);
    assert.ok(artifact, `No packed tarball exists for ${name}.`);
    return [name, `file:${artifact.tarballPath}`];
  }));
  await writeFile(path.join(consumerRoot, "package.json"), JSON.stringify({
    name: "agent-sdk-provider-opencode-proof", version: "1.0.0", private: true, type: "module",
    packageManager: "pnpm@11.7.0", engines: { node: ">=22.0.0" },
    dependencies, devDependencies: { "@types/node": "24.10.1", typescript: "5.9.3" },
  }, null, 2) + "\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    target: "ES2022", lib: ["ES2024", "DOM"], module: "NodeNext", moduleResolution: "NodeNext", outDir: "dist", rootDir: "src",
    strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: false, types: ["node"],
  }, include: ["src/**/*.ts"] }, null, 2) + "\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, "pnpm-workspace.yaml"), "packages: []\n\nautoInstallPeers: false\n", { flag: "wx" });
  await writeFile(path.join(consumerRoot, ".pnpmfile.cjs"), packedOverridesSource(dependencies), { flag: "wx" });
  await copyFile(path.join(repoRoot, DIRECTORY, "offline-guard.mjs"), path.join(consumerRoot, "offline-guard.mjs"));
  await copyFile(path.join(repoRoot, DIRECTORY, "consumer.ts"), path.join(sourceRoot, "consumer.ts"));

  await run("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], { cwd: consumerRoot });
  await assertNoForbiddenPackages(consumerRoot);
  const resolver = createRequire(path.join(consumerRoot, "package.json"));
  for (const { manifest } of artifacts) {
    if (OPENCODE_CONSUMER_PACKAGES.includes(manifest.name)) continue;
    assert.throws(() => resolver.resolve(`${manifest.name}/package.json`), { code: "MODULE_NOT_FOUND" },
      `${manifest.name} must not be installed for the provider-opencode proof.`);
  }
  await run("pnpm", ["exec", "tsc", "--project", "tsconfig.json"], { cwd: consumerRoot });
  await assertGuardRefusesRedirects(consumerRoot, run);

  const temporary = [tmpdir(), await realpath(tmpdir())];
  const permission = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
  const execution = await run(process.execPath, [
    permission, "--allow-child-process", `--allow-fs-read=${await realpath(consumerRoot)}`,
    ...temporary.flatMap((directory) => [`--allow-fs-read=${directory}`, `--allow-fs-write=${directory}`]),
    "--import", "./offline-guard.mjs", path.join("dist", "consumer.js"),
  ], { cwd: consumerRoot, timeoutMs: 60_000 });
  const lines = execution.stdout.trim().split("\n");
  assert.deepEqual(lines, EXPECTED_OPENCODE_CONSUMER_LINES);
  process.stdout.write(`${lines.join("\n")}\n`);

  return {
    proof: "packed-provider-opencode",
    scope: "installed tarballs only; loopback only; Node Permission Model limited to the consumer and temporary directories",
    packages: OPENCODE_CONSUMER_PACKAGES,
    lines,
    files: await Promise.all(["consumer.ts", "offline-guard.mjs", "proof.mjs"].map(async (file) => ({
      path: `${DIRECTORY}/${file}`,
      sha256: createHash("sha256").update(await readFile(path.join(repoRoot, DIRECTORY, file))).digest("hex"),
    }))),
  };
}
