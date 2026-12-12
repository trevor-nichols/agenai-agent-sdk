import assert from "node:assert/strict";
import { checkPlan, sequentialSteps } from "./check-plan.mjs";
import { runCheckStep } from "./run-check-step.mjs";

const [mode, shard, ...extra] = process.argv.slice(2);
assert(extra.length === 0 && (mode === "--run" || mode === "--verify-shard" ? shard !== undefined
  : shard === undefined && [undefined, "--list", "--steps"].includes(mode)),
"Usage: check-shards.mjs [--list | --steps | --verify-shard <id> | --run <id>]");

if (mode === "--steps") {
  // The release gate uses this independent expansion to verify its reviewed step list.
  process.stdout.write(sequentialSteps().map(({ command }) => command).join("\n") + "\n");
} else {
  const plan = checkPlan();
  if (mode === "--list") {
    process.stdout.write(JSON.stringify([...plan.keys()]) + "\n");
  } else if (mode === undefined) {
    process.stdout.write(`Public check coverage verified across ${plan.size} shards.\n`);
  } else {
    const work = plan.get(shard);
    assert(work, `Unknown shard: ${shard}`);
    if (mode === "--run") {
      for (const step of work) {
        const identity = { shard, step: step.command, startedAt: new Date().toISOString() };
        process.stdout.write(`[check:shard] ${JSON.stringify({ ...identity, event: "start" })}\n`);
        let result;
        try {
          result = runCheckStep(step);
        } catch (error) {
          result = { status: 1, signal: null, error };
        }
        process.stdout.write(`[check:shard] ${JSON.stringify({
          ...identity, event: "finish", finishedAt: new Date().toISOString(),
          exit: result.error ? 1 : result.status, signal: result.signal,
        })}\n`);
        if (result.error) throw result.error;
        if (result.status !== 0) {
          process.exitCode = result.status ?? 1;
          break;
        }
      }
    }
  }
}
