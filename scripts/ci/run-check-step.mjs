import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { repositoryRoot } from "./check-plan.mjs";

function withoutShardLifecycle() {
  const env = { ...process.env };
  if (env.npm_lifecycle_event !== "check:shard") return env;

  // pnpm 11.7 prefixes bin, node-gyp and workspace bin for this root lifecycle.
  // Let the package's own pnpm invocation add its prefix to the original PATH.
  const bin = path.normalize(path.join(repositoryRoot, "node_modules", ".bin"));
  const [scriptBin, nodeGypBin, workspaceBin, ...original] = env.PATH.split(path.delimiter);
  assert(path.normalize(scriptBin) === bin && path.basename(nodeGypBin) === "node-gyp-bin"
    && path.normalize(workspaceBin) === bin, "Unsupported pnpm check:shard PATH prefix");
  env.PATH = original.join(path.delimiter);
  return env;
}

function shellWord(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function runCheckStep({ args, split }) {
  const options = { cwd: repositoryRoot, stdio: "inherit" };
  if (!split) return spawnSync("pnpm", args, options);

  const env = withoutShardLifecycle();
  const scratch = mkdtempSync(path.join(tmpdir(), "sdk-shard-shell-"));
  try {
    const shell = path.join(scratch, "test-shell");
    // pnpm supplies the native test command and lifecycle environment. Substitute only its operands.
    const checks = [
      '[ "$#" -eq 2 ]',
      '[ "$1" = -c ]',
      `[ "$2" = ${shellWord(split.script)} ]`,
      '[ "$npm_lifecycle_event" = test ]',
      `[ "$npm_package_name" = ${shellWord(split.package)} ]`,
    ];
    writeFileSync(shell, [
      "#!/usr/bin/env sh",
      `if ! { ${checks.join(" && ")}; }; then`,
      '  printf "%s\\n" "Unexpected pnpm lifecycle for file shard" >&2',
      "  exit 2",
      "fi",
      split.argv.map(shellWord).join(" "),
      "",
    ].join("\n"), { mode: 0o700, flag: "wx" });
    return spawnSync("pnpm", [`--config.script-shell=${shell}`, "--config.shell-emulator=false", ...args], { ...options, env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
