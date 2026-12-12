import assert from "node:assert/strict";

export function assertNativeHistoryEnvironment(workflow, jobName, checkName = "Check SDK") {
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
