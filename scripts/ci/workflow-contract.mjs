import assert from "node:assert/strict";
import { PUBLIC_PACKAGE_POLICIES } from "../release/package-inventory.mjs";

const CHECK_JOBS = ["discover", "shards-22", "shards-24", "node-22", "node-24"];
const RELEASE_REFS = "(startsWith(github.ref, 'refs/tags/v') || "
  + "(github.ref == 'refs/heads/main' && startsWith(inputs.release_ref, 'v')))";
const FRESH = "inputs.original_artifact_id == ''";
const RESTORED = "inputs.original_artifact_id != ''";
const RECOVERY_SOURCES = [
  ".npmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
  ...PUBLIC_PACKAGE_POLICIES.map(({ root }) => root),
  "scripts/architecture/check-agent-sdk-external-consumer.mjs", "scripts/architecture/check-agent-sdk-sandbox-consumer.mjs",
  "scripts/development/agent-sandbox-qualification", "scripts/architecture/agent-sdk-consumers", "examples",
];
const RELEASE_GUARD = `
  set -euo pipefail
  root_version="$(node --print "require('./package.json').version")"
  if [[ "$RELEASE_TAG" != "v$root_version" || "$RELEASE_REF" != "refs/tags/$RELEASE_TAG" ]]; then
    echo "Release tag $RELEASE_TAG does not match root version $root_version." >&2
    exit 1
  fi
  if [[ -n "$ORIGINAL_ARTIFACT_ID" && "$GITHUB_REF" != "refs/heads/main" ]]; then
    echo "Original artifact restoration requires guarded main recovery." >&2
    exit 1
  fi
  node scripts/release/verify-release-set.mjs --release-ref "$RELEASE_REF"
  release_commit="$(git rev-parse "$RELEASE_REF^{commit}")"
  if [[ "$GITHUB_REF" != "$RELEASE_REF" ]]; then
    if [[ "$GITHUB_REF" != "refs/heads/main" || -z "\${{ inputs.release_ref }}" ]]; then
      echo "Release recovery must run from main with an explicit release_ref." >&2
      exit 1
    fi
    git diff --exit-code "$release_commit" HEAD -- ${RECOVERY_SOURCES.join(" ")}
  elif [[ "$release_commit" != "$GITHUB_SHA" ]]; then
    echo "Release tag $RELEASE_TAG does not resolve to workflow commit $GITHUB_SHA." >&2
    exit 1
  fi
  echo "RELEASE_SHA=$release_commit" >> "$GITHUB_ENV"`;
const TREE_CHECK = `
  set -euo pipefail
  if [[ "$(git rev-parse 'HEAD^{tree}')" != "$CHECKED_TREE" ]]; then
    echo "Release checkout does not match the checked tree $CHECKED_TREE." >&2
    exit 1
  fi`;

// Shell scripts compare line by line, ignoring indentation and line continuations; actions compare without their ref.
function commandLines(script) {
  return script.replace(/\\\n/gu, " ").split("\n").map((line) => line.trim().replace(/\s+/gu, " ")).filter(Boolean);
}

function describeStep({ uses, run, ...step }) {
  return { ...step, ...(uses && { uses: uses.replace(/@.*$/u, "") }), ...(run !== undefined && { run: commandLines(run) }) };
}

const PUBLISH_THROUGH_RETENTION = [
  { name: "Check out release tag", uses: "actions/checkout", with: { "fetch-depth": 0 } },
  { name: "Install pnpm", if: FRESH, uses: "pnpm/action-setup" },
  { name: "Set up Node.js", uses: "actions/setup-node",
    with: { "node-version": 24, "registry-url": "https://registry.npmjs.org", "package-manager-cache": false } },
  { name: "Install dependencies", if: FRESH, run: ["pnpm install --frozen-lockfile"] },
  { name: "Set up Python for release archives", uses: "actions/setup-python", with: { "python-version": "3.14.4" } },
  { name: "Verify release tag and package versions", shell: "bash", run: commandLines(RELEASE_GUARD) },
  { name: "Verify checked source tree", if: FRESH, shell: "bash",
    env: { CHECKED_TREE: "${{ needs.discover.outputs.tree }}" }, run: commandLines(TREE_CHECK) },
  { name: "Build public packages", if: FRESH, run: ["pnpm build"] },
  { name: "Check retained-artifact recovery tooling", if: RESTORED, run: ["node --test scripts/release/*.test.mjs"] },
  { name: "Restore original release artifact", if: RESTORED, env: { GITHUB_TOKEN: "${{ github.token }}" },
    run: ['node scripts/release/restore-release-artifact.mjs --artifact-id "$ORIGINAL_ARTIFACT_ID"'] },
  { name: "Pack release tarballs", if: FRESH, shell: "bash", run: [
    "set -euo pipefail",
    "mkdir release",
    ...PUBLIC_PACKAGE_POLICIES.map(({ name }) => `pnpm --filter ${name} pack --pack-destination "$GITHUB_WORKSPACE/release"`),
    "ls -1 release/*.tgz",
  ] },
  { name: "Verify complete release artifact set",
    run: ['node scripts/release/verify-release-set.mjs --release-ref "$RELEASE_REF" --release-directory release'] },
  { name: "Retain exact pre-publication artifacts", uses: "actions/upload-artifact", with: {
    name: "npm-release-${{ env.RELEASE_TAG }}-attempt-${{ github.run_attempt }}",
    path: "release/*.tgz\npnpm-lock.yaml\n.agenai-export.json\nrelease-artifact-receipt.json\n",
    "include-hidden-files": true, "if-no-files-found": "error", "retention-days": 90,
  } },
];
// Each package is inspected and then published from its own tarball, gated on its own inspection.
const PUBLICATIONS = PUBLIC_PACKAGE_POLICIES.flatMap(({ name }) => {
  const slug = name.slice("@agen-ai/".length), id = slug.replaceAll("-", "_");
  const tarball = `release/agen-ai-${slug}-\${RELEASE_TAG#v}.tgz`;
  return [
    { id, run: [`node scripts/release/verify-package-publication.mjs --tarball ${tarball} --npm-tag "\${{ inputs.npm_tag }}" `
      + '--release-ref "$RELEASE_REF" --release-sha "$RELEASE_SHA" --github-output "$GITHUB_OUTPUT"'] },
    { if: `steps.${id}.outputs.action == 'publish'`, run: [`npm publish ./${tarball} --access public --tag "\${{ inputs.npm_tag }}"`] },
  ];
});
const PUBLISH_PACKAGE_COMMANDS = [
  /^pnpm install --frozen-lockfile$/u,
  /^pnpm build$/u,
  /^pnpm --filter @agen-ai\/[a-z-]+ pack --pack-destination "\$GITHUB_WORKSPACE\/release"$/u,
  /^npm publish \.\/release\/agen-ai-[a-z-]+-\$\{RELEASE_TAG#v\}\.tgz --access public --tag "\$\{\{ inputs\.npm_tag \}\}"$/u,
  /^npm install --ignore-scripts --no-audit --no-fund$/u,
  /^npm audit signatures$/u,
];

function assertNativeHistoryEnvironment(workflow, jobName, checkName) {
  const job = workflow.jobs?.[jobName];
  assert.equal(job?.["runs-on"], "ubuntu-24.04");
  const steps = job.steps;
  const setupIndex = steps.findIndex((step) => step.name === "Provision Linux native history sandbox");
  const checkIndex = steps.findIndex((step) => step.name === checkName);
  const restoreIndex = steps.findIndex((step) => step.name === "Restore Ubuntu native history namespace restriction");
  assert(setupIndex >= 0 && setupIndex < checkIndex && checkIndex < restoreIndex);
  const setup = steps[setupIndex], restore = steps[restoreIndex];
  assert.equal(restore.if, "always()");
  for (const step of [setup, restore]) {
    assert.equal(step.shell, "bash");
    assert.equal(step.env.NATIVE_HISTORY_RUNNER_ENVIRONMENT, "${{ runner.environment }}");
    assert.equal(step.env.NATIVE_HISTORY_RUNNER_OS, "${{ runner.os }}");
    assert.match(step.run, /NATIVE_HISTORY_RUNNER_ENVIRONMENT:-.*github-hosted/u);
    assert.match(step.run, /NATIVE_HISTORY_RUNNER_OS:-.*Linux/u);
    assert.match(step.run, /ImageOS:-.*ubuntu24/u);
  }
  assert.match(setup.run, /apt-get install --yes --no-install-recommends bubblewrap/u);
  assert.match(setup.run, /read -r apparmor_userns_original/u);
  assert.match(setup.run, /NATIVE_HISTORY_APPARMOR_USERNS_ORIGINAL=%s/u);
  assert.match(setup.run, /sysctl --write kernel\.apparmor_restrict_unprivileged_userns=0/u);
  for (const flag of ["--unshare-user", "--uid 0", "--gid 0", "--unshare-net", "--unshare-pid", "--ro-bind / /", "--clearenv", "-- /usr/bin/true"]) {
    assert(setup.run.includes(flag), `Native history namespace smoke is missing ${flag}`);
  }
  assert.match(restore.run, /sysctl --write "kernel\.apparmor_restrict_unprivileged_userns=\$\{NATIVE_HISTORY_APPARMOR_USERNS_ORIGINAL\}"/u);
}

export function assertParallelWorkflow(ci, reusable) {
  const checkoutRef = "${{ github.sha }}";
  const takesShard = "${{ matrix.shard }}";
  const worker = reusable.jobs.worker;
  assert.deepEqual(reusable.on.workflow_call.inputs, {
    node: { required: true, type: "string" },
    shard: { required: true, type: "string" },
  });
  assert.deepEqual(worker.steps.map(({ name }) => name), [
    "Check out repository",
    "Install pnpm",
    "Set up Node.js",
    "Install dependencies",
    "Build public packages",
    "Set up Python for offline registry installation fixtures",
    "Set up uv for offline registry installation fixtures",
    "Provision Linux native history sandbox",
    "Runner facts",
    "Check SDK shard",
    "Restore Ubuntu native history namespace restriction",
    "Write shard completion",
    "Upload shard completion",
  ]);

  const [checkout, pnpm, node, install, build, python, uv, setup, facts, check, restore, write, upload] = worker.steps;
  assert.equal(worker.if, undefined);
  assert.equal(worker["continue-on-error"], undefined);
  for (const step of worker.steps) assert.equal(step["continue-on-error"], undefined);
  for (const step of worker.steps.slice(0, 10)) assert.equal(step.if, undefined, `${step.name} must run on success`);
  assert.match(checkout.uses, /^actions\/checkout@/u);
  assert.deepEqual(checkout.with, { ref: checkoutRef });
  assert.match(pnpm.uses, /^pnpm\/action-setup@/u);
  assert.match(node.uses, /^actions\/setup-node@/u);
  assert.deepEqual(node.with, { "node-version": "${{ inputs.node }}", cache: "pnpm", "cache-dependency-path": "pnpm-lock.yaml" });
  assert.equal(install.run, "pnpm install --frozen-lockfile");
  assert.equal(build.run, "pnpm build");
  assert.match(python.uses, /^actions\/setup-python@[a-f0-9]{40}$/u);
  assert.equal(python.with["python-version"], "3.14.4");
  assert.match(uv.uses, /^astral-sh\/setup-uv@[a-f0-9]{40}$/u);
  assert.equal(uv.with.version, "0.11.28");
  assertNativeHistoryEnvironment(reusable, "worker", check.name);
  for (const fragment of ["--ro-bind-fd 3 /usr/share", "--bind-fd 3", "/usr/bin/touch", "test -f"]) {
    assert(setup.run.includes(fragment), `Native history fd bind probe is missing ${fragment}`);
  }
  for (const fact of ["git rev-parse HEAD", "'HEAD^{tree}'", "node --version", "tmpdir()", "availableParallelism()", "python3 --version", "uv --version"]) {
    assert(facts.run.includes(fact), `Runner facts is missing ${fact}`);
  }
  assert.equal(check.id, "shard");
  assert.deepEqual(check.env, { SHARD_ID: "${{ inputs.shard }}" });
  assert.equal(check.run, 'pnpm check:shard "$SHARD_ID"');
  assert.equal(restore.id, "restore");
  assert.equal(write.id, "completion");
  assert.equal(write.if, "success() && steps.shard.outcome == 'success' && steps.restore.outcome == 'success'");
  assert.deepEqual(write.env, { NODE_MAJOR: "${{ inputs.node }}", SHARD_ID: "${{ inputs.shard }}" });
  assert.equal(write.run, 'node scripts/ci/completion.mjs write "${RUNNER_TEMP}/completion.json"');
  assert.equal(upload.if, "success() && steps.completion.outcome == 'success'");
  assert.match(upload.uses, /^actions\/upload-artifact@/u);
  assert.deepEqual(upload.with, {
    name: "sdk-check-${{ github.run_id }}-${{ github.run_attempt }}-${{ inputs.node }}-${{ inputs.shard }}",
    path: "${{ runner.temp }}/completion.json",
    "if-no-files-found": "error",
  });

  const discover = ci.jobs.discover;
  assert.deepEqual(discover.outputs, {
    shards: "${{ steps.plan.outputs.shards }}",
    tree: "${{ steps.plan.outputs.tree }}",
  });
  const [discoveryCheckout, discoveryNode, plan] = discover.steps;
  assert.equal(discover.steps.length, 3);
  for (const step of discover.steps) assert.equal(step.if, undefined);
  assert.match(discoveryCheckout.uses, /^actions\/checkout@/u);
  assert.deepEqual(discoveryCheckout.with, { ref: checkoutRef });
  assert.match(discoveryNode.uses, /^actions\/setup-node@/u);
  assert.equal(plan.id, "plan");
  assert.match(plan.run, /git rev-parse "\$\{GITHUB_SHA\}\^\{tree\}"/u);
  assert.match(plan.run, /node scripts\/ci\/check-shards\.mjs --list/u);

  for (const major of ["22", "24"]) {
    const matrixId = `shards-${major}`;
    const shards = ci.jobs[matrixId];
    assert.equal(shards.name, `Node ${major} / ${takesShard}`);
    assert.equal(shards.needs, "discover");
    assert.equal(shards.if, undefined);
    assert.deepEqual(shards.strategy, {
      "fail-fast": false,
      matrix: { shard: "${{ fromJSON(needs.discover.outputs.shards) }}" },
    });
    assert.equal(shards.uses, "./.github/workflows/ci-shard.yml");
    assert.deepEqual(shards.with, { node: major, shard: takesShard });

    const aggregate = ci.jobs[`node-${major}`];
    assert.equal(aggregate.name, `Node ${major}`);
    assert.equal(aggregate.if, "always()");
    assert.deepEqual(aggregate.needs, ["discover", matrixId]);
    assert.equal(aggregate["continue-on-error"], undefined);
    for (const step of aggregate.steps) assert.equal(step["continue-on-error"], undefined);
    const [aggregateCheckout, aggregateNode, download, verify] = aggregate.steps;
    assert.equal(aggregate.steps.length, 4);
    assert.match(aggregateCheckout.uses, /^actions\/checkout@/u);
    assert.deepEqual(aggregateCheckout.with, { ref: checkoutRef });
    assert.match(aggregateNode.uses, /^actions\/setup-node@/u);
    assert.equal(download.if, `needs.discover.result == 'success' && needs.${matrixId}.result == 'success'`);
    assert.match(download.uses, /^actions\/download-artifact@/u);
    assert.deepEqual(download.with, {
      pattern: "sdk-check-${{ github.run_id }}-${{ github.run_attempt }}-" + major + "-*",
      path: "${{ runner.temp }}/sdk-completions",
      "merge-multiple": false,
    });
    assert.equal(verify.if, "always()");
    assert.deepEqual(verify.env, {
      NODE_MAJOR: major,
      DISCOVERY_RESULT: "${{ needs.discover.result }}",
      MATRIX_RESULT: "${{ needs." + matrixId + ".result }}",
      EXPECTED_SHARDS: "${{ needs.discover.outputs.shards }}",
      EXPECTED_TREE: "${{ needs.discover.outputs.tree }}",
    });
    assert.equal(verify.run, 'node scripts/ci/completion.mjs verify "${RUNNER_TEMP}/sdk-completions"');
  }
}

export function assertReleaseWorkflow(release, ci, reusable) {
  // Original-artifact recovery skips the check: its archives were packed only after their own attempt's check passed.
  assert.deepEqual(Object.keys(release.jobs), [...CHECK_JOBS, "publish"]);
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.deepEqual(reusable.permissions, { contents: "read" });
  assert.equal(reusable.jobs.worker.permissions, undefined);
  assert.deepEqual(release.concurrency, { group: "npm-release", "cancel-in-progress": false });

  const admission = {
    discover: `${FRESH} && ${RELEASE_REFS}`,
    "node-22": "always() && needs.discover.result != 'skipped'",
    "node-24": "always() && needs.discover.result != 'skipped'",
  };
  for (const id of CHECK_JOBS) {
    const job = release.jobs[id];
    assert.equal(job.if, admission[id], `Release ${id} admission`);
    assert.deepEqual({ ...job, if: undefined }, { ...ci.jobs[id], if: undefined }, `Release ${id} must be ci.yml's job`);
    assert.equal(job.permissions, undefined, `Release ${id} must keep the read-only workflow token`);
  }

  const publish = release.jobs.publish;
  assert.deepEqual(publish.needs, CHECK_JOBS);
  const checked = CHECK_JOBS.map((id) => `needs.${id}.result == 'success'`).join(" && ");
  assert.equal(publish.if, `${RELEASE_REFS} && !cancelled() && (${RESTORED} || (${checked}))`);
  assert.deepEqual(publish.permissions, { actions: "read", contents: "read", "id-token": "write" });

  const retention = publish.steps.findIndex((step) => step.name === "Retain exact pre-publication artifacts");
  assert.deepEqual(publish.steps.slice(0, retention + 1).map(describeStep), PUBLISH_THROUGH_RETENTION,
    "Publish steps through artifact retention");
  const publications = publish.steps.slice(retention + 1, retention + 1 + PUBLICATIONS.length);
  const described = publications.map(describeStep);
  for (const step of described) delete step.name;
  assert.deepEqual(described, PUBLICATIONS, "Package inspections and publications");
  for (let index = 0; index < publications.length; index += 2) {
    const label = publications[index].name.match(/^Inspect (.+) publication$/u)?.[1];
    assert.ok(label && publications[index + 1].name === `Publish ${label}`, `${publications[index].name} must precede its publish step`);
  }
  assert.equal(publish.steps[retention + 1 + PUBLICATIONS.length]?.name, "Verify all package publications");
  assert.equal(publish["continue-on-error"], undefined);
  for (const step of publish.steps) assert.equal(step["continue-on-error"], undefined, `${step.name} must fail the job`);

  const commands = publish.steps.flatMap(({ run = "" }) => [...run.matchAll(/\b(?:pnpm|npm|npx|yarn)\s[^\n&|;]*/gu)]
    .map(([command]) => command.trim()));
  for (const command of commands) {
    assert.ok(PUBLISH_PACKAGE_COMMANDS.some((pattern) => pattern.test(command)), `Publish must not run the check itself: ${command}`);
  }
  const serialized = JSON.stringify(publish.steps);
  assert.doesNotMatch(serialized, /scripts\/ci\//u, "Publish must not run shard tooling");
  assert.doesNotMatch(serialized, /\b(?:sysctl|apt-get|bwrap)\b/u, "Publish must not change host policy");
}
