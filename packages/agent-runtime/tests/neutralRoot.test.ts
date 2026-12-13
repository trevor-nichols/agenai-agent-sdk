// ------------------------------------------------------------------------------------------------
//                neutralRoot.test.ts - The built root entry loads without Node built-ins
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test from "node:test";

import { parseAgentArtifactId, parseAgentConfigurationRevisionId, parseAgentSessionId } from "@agen-ai/agent-protocol";

import { createAgentArtifactCandidate, validateAgentProviderAdapter } from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

const RESOLVE_HOOK = `data:text/javascript,${encodeURIComponent([
  "import { isBuiltin } from 'node:module';",
  "export async function resolve(specifier, context, next) {",
  "  if (isBuiltin(specifier)) throw new Error('blocked Node built-in ' + specifier);",
  "  return next(specifier, context);",
  "}",
].join("\n"))}`;
const BLOCK_BUILTINS = `data:text/javascript,${encodeURIComponent(
  `import { register } from 'node:module'; register(${JSON.stringify(RESOLVE_HOOK)});`,
)}`;

/** The child receives isolated paths, including the private homes the Codex and Claude Code preloads require. */
function importWithoutBuiltins(specifier: string) {
  const home = mkdtempSync(join(tmpdir(), "runtime-neutral-home-"));
  const temporary = mkdtempSync(join(tmpdir(), "runtime-neutral-tmp-"));
  try {
    return spawnSync(process.execPath, ["--import", BLOCK_BUILTINS, "--input-type=module",
      "--eval", `await import(${JSON.stringify(specifier)}); console.log("imported");`],
    { encoding: "utf8", env: { HOME: home, TMPDIR: temporary, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude") } });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

test("the built root and usage entries import with every Node built-in unavailable", () => {
  const blocked = importWithoutBuiltins("node:path");
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /blocked Node built-in node:path/u);
  for (const entry of ["../dist/index.js", "../dist/usage/index.js"]) {
    const imported = importWithoutBuiltins(new URL(entry, import.meta.url).href);
    assert.equal(imported.status, 0, `${entry}: ${imported.stderr}`);
    assert.equal(imported.stdout.trim(), "imported");
  }
});

test("artifact digests are the SHA-256 Node computes, at every padding boundary and the size limit", () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 4_096, 10 * 1024 * 1024]) {
    const bytes = new Uint8Array(randomBytes(size));
    const candidate = createAgentArtifactCandidate({
      descriptor: { artifactId: parseAgentArtifactId(`artifact:${size}`), kind: "diff", displayName: "change.diff", mediaType: "text/x-diff" },
      source: { kind: "bytes", bytes }, delivery: "best_effort",
    });
    assert.equal(candidate.descriptor.digest?.value, createHash("sha256").update(bytes).digest("hex"), `size ${size}`);
  }
});

test("a working directory is accepted exactly when POSIX path calls it canonical and absolute", async () => {
  const fake = createFakeAgentProvider();
  const instance = await fake.driver.materialize(fake.definition);
  const adapter = validateAgentProviderAdapter(instance.capabilities, instance.adapter);
  const configuration = { kind: "selected" as const, revision: parseAgentConfigurationRevisionId("paths"), catalogRevision: 1, selections: [] };
  const paths = ["/", "/workspace", "/workspace/", "//workspace", "/work//space", "/work/./space", "/work/../space",
    "/workspace/.", "/workspace/..", "/..", "workspace", "./workspace", "/a/b/c/", "/.hidden/dir", "/a..b/c.d"];
  for (const [index, workingDirectory] of paths.entries()) {
    const canonical = posix.isAbsolute(workingDirectory) && posix.normalize(workingDirectory) === workingDirectory;
    const opening = adapter.createSession({ sessionId: parseAgentSessionId(`paths:${index}`), workingDirectory, configuration, onBindingCreated() {} });
    if (canonical) await (await opening).close({ reason: "idle" });
    else await assert.rejects(Promise.resolve(opening), /canonical absolute path/u, workingDirectory);
  }
  await instance.dispose();
});
