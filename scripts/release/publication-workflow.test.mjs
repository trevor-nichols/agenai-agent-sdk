import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { PUBLIC_PACKAGE_POLICIES } from "./package-inventory.mjs";

const execFileAsync = promisify(execFile);
const workflow = await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
const block = workflow.match(/      - name: Verify all package publications\n[\s\S]*?        run: \|\n([\s\S]*?)(?=\n      - name:)/u);
assert.ok(block, "workflow must contain the complete publication verification command");
const verificationCommand = block[1].split("\n").map((line) => line.slice(10)).join("\n");
// Each wait reports, on descriptor 3, the checks the workflow has entered and the ones it waits for; its exit
// reports the checks still running, whether or not they have started reporting. Bash 3.2 can enter the exit trap
// with status 0 after a failed expansion, so a zero exit that did not reach the command's end becomes `incomplete`.
const incomplete = 86;
const reportJobs = String.raw`verification_completed=
wait() {
  printf '{"kind":"wait","entered":[%s],"waiting":[%s]}\n' "$(jobs -p | paste -sd, -)" "$(IFS=,; echo "$*")" >&3
  builtin wait "$@"
}
report_exit() {
  local status=$?
  printf '{"kind":"exit","outstanding":[%s]}\n' "$(jobs -p | paste -sd, -)" >&3
  if ((status == 0)) && [[ -z $verification_completed ]]; then status=${incomplete}; fi
  exit "$status"
}
trap report_exit EXIT`;
const completeCommand = String.raw`verification_status=$?
verification_completed=yes
exit "$verification_status"`;

async function runVerification(t, fail) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agenai-publication-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "release"));
  await mkdir(path.join(root, "bin"));
  const archives = Array.from({ length: 17 }, (_, index) => `release/package-${index}.tgz`);
  for (const archive of archives) await writeFile(path.join(root, archive), "admitted fixture");
  await writeFile(path.join(root, "bin/node"), '#!/bin/sh\nexec "$ACTUAL_NODE" "$RECORDER" "$@"\n', { mode: 0o755 });
  const recorder = path.join(root, "recorder.mjs");
  await writeFile(recorder, `
    import { writeSync } from 'node:fs';
    const args = process.argv.slice(2);
    const archive = args[args.indexOf('--tarball') + 1];
    const report = (event) => writeSync(3, JSON.stringify({ ...event, archive }) + '\\n');
    // A signal listener alone does not keep Node running.
    const holding = setInterval(() => {}, 2 ** 30);
    process.once('SIGUSR2', () => {
      clearInterval(holding);
      report({ kind: 'end' });
      if (process.env.FAIL === 'yes' && archive.endsWith('package-0.tgz')) process.exitCode = 1;
    });
    report({ kind: 'start', pid: process.pid, args });
  `);
  const shell = spawn("bash", ["-c", `${reportJobs}\n${verificationCommand}\n${completeCommand}`], {
    cwd: root,
    detached: true,
    timeout: 10_000,
    stdio: ["ignore", "ignore", "inherit", "pipe"],
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, ACTUAL_NODE: process.execPath,
      RECORDER: recorder, NPM_TAG: "beta", RELEASE_REF: "refs/tags/v0.4.9",
      RELEASE_SHA: "0123456789abcdef0123456789abcdef01234567", FAIL: fail ? "yes" : "no" },
  });
  let running = true;
  const exited = new Promise((resolve) => shell.once("exit", (code, signal) => {
    running = false;
    // Checks still held were never joined; ending them closes their report.
    try { process.kill(-shell.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    resolve({ code, signal });
  }));
  const events = [];
  const started = new Set();
  const held = new Set();
  let joining = { entered: [], waiting: [] };
  let outstanding;
  for await (const line of createInterface({ input: shell.stdio[3] })) {
    const event = JSON.parse(line);
    if (event.kind === "wait") joining = event;
    else if (event.kind === "exit") outstanding = event.outstanding;
    else events.push(event);
    if (event.kind === "start") {
      started.add(event.pid);
      held.add(event.pid);
    }
    // A check ends only when the workflow waits for it after every check it entered has started, so the
    // workflow alone decides how many run at once and whether it joins them.
    if (running && joining.entered.every((pid) => started.has(pid))) {
      for (const pid of joining.waiting) if (held.delete(pid)) process.kill(pid, "SIGUSR2");
    }
  }
  const { code, signal } = await exited;
  if (code === incomplete) throw new Error("publication verification exited 0 before its command completed");
  if (code !== 0 && code !== 1) throw new Error(`publication verification exited with ${code ?? signal}`);
  assert.ok(outstanding, "workflow must report the checks still running when it exits");
  assert.deepEqual(outstanding, [], "workflow must join every check it starts before exiting");
  const active = new Set();
  let peak = 0;
  for (const event of events) {
    if (event.kind === "start") {
      active.add(event.archive);
      peak = Math.max(peak, active.size);
    } else assert.ok(active.delete(event.archive));
  }
  assert.equal(peak, 3);
  assert.equal(active.size, 0, "workflow must join all entered checks before exiting");
  return { exitCode: code, events, archives };
}

test("publication workflow verifies all 17 archives with at most three concurrent checks", async (t) => {
  const { exitCode, events, archives } = await runVerification(t, false);
  assert.equal(exitCode, 0);
  const starts = events.filter((event) => event.kind === "start");
  assert.deepEqual(starts.map((event) => event.archive).sort(), [...archives].sort());
  for (const { archive, args } of starts) {
    assert.deepEqual(args, ["scripts/release/verify-package-publication.mjs", "--tarball", archive,
      "--npm-tag", "beta", "--release-ref", "refs/tags/v0.4.9", "--release-sha",
      "0123456789abcdef0123456789abcdef01234567", "--require-present", "--attempts", "90", "--delay-ms", "10000"]);
  }
});

test("publication workflow fails a rejected batch after joining every entered verifier", async (t) => {
  const { exitCode, events } = await runVerification(t, true);
  assert.equal(exitCode, 1);
  assert.equal(events.filter((event) => event.kind === "start").length, 3);
  assert.equal(events.filter((event) => event.kind === "end").length, 3);
});

test("signature audit installs every admitted package at the release version", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agenai-signature-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "bin"));
  await mkdir(path.join(root, "scripts/release"), { recursive: true });
  await writeFile(path.join(root, "scripts/release/package-inventory.mjs"),
    await readFile(new URL("./package-inventory.mjs", import.meta.url)));
  const recorder = path.join(root, "npm.mjs");
  await writeFile(path.join(root, "bin/npm"), '#!/bin/sh\nexec "$ACTUAL_NODE" "$RECORDER" "$@"\n', { mode: 0o755 });
  await writeFile(recorder, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'init') writeFileSync('package.json', '{}');
    if (args[0] === 'install') {
      const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
      const requested = args.filter(arg => arg.startsWith('@')).map(spec => {
        const at = spec.lastIndexOf('@'); return [spec.slice(0, at), spec.slice(at + 1)];
      });
      appendFileSync(process.env.RECORD, JSON.stringify({ command: 'install', args,
        dependencies: { ...manifest.dependencies, ...Object.fromEntries(requested) } }) + '\\n');
    }
    if (args[0] === 'audit') appendFileSync(process.env.RECORD, JSON.stringify({ command: 'audit', args }) + '\\n');
  `);
  const block = workflow.match(/      - name: Verify registry signatures and provenance\n[\s\S]*?        run: \|\n([\s\S]*?)(?=\n      - name:|$)/u);
  assert.ok(block);
  const command = block[1].split("\n").map((line) => line.slice(10)).join("\n");
  const record = path.join(root, "events.jsonl");
  await execFileAsync("bash", ["-c", command], { cwd: root, timeout: 10_000,
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, ACTUAL_NODE: process.execPath,
      RECORDER: recorder, RECORD: record, RELEASE_TAG: "v0.4.13" } });
  const [install, audit, ...extra] = (await readFile(record, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(install.dependencies, Object.fromEntries(PUBLIC_PACKAGE_POLICIES.map(({ name }) => [name, "0.4.13"])));
  assert.ok(install.args.includes("--ignore-scripts"));
  assert.deepEqual(audit, { command: "audit", args: ["audit", "signatures"] });
  assert.deepEqual(extra, []);
});
