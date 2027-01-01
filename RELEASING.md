# Releasing

## Coordinated 0.5.5 candidate

**Pending publication.** The private standalone root and all seventeen package manifests
declare `0.5.5`. The package set, publication order and Agent Protocol V14 are unchanged.
Review the [changelog](CHANGELOG.md#055---pending) and [upgrade guide](UPGRADING-TO-0.5.5.md).

For [source preparation](#source-preparation), use the same reviewed lockfile in clean
Node.js 22 and 24 checkouts. Run `pnpm install --frozen-lockfile`, `node scripts/ci/check-shards.mjs`,
`pnpm check` and `node scripts/release/verify-release-set.mjs` in each. Expect
`Coordinated 0.5.5 release set admitted (17 packages).` Retain the archives from
`pnpm test:external-consumer --output <fresh-directory>` and their SHA-256 digests. Run
the [native controls checks](UPGRADING-TO-0.5.5.md#verify-the-candidate) in a second fresh directory.
Both commands pack independently. Compare the names and SHA-256 digests of all seventeen
`packs/*.tgz` files before attributing results to the same archives. Even dependency key
order can change the digest. Keep differing builds separate and do not transfer a check
from one to another. Qualify the actual release archives using the full procedure below.
Record each platform and route separately. Scripted peers establish local behavior only.

The `native-controls` profile exercises all four controlled providers with Cursor SDK
1.7.0 and Claude Agent SDK 0.3.358. A second install checks imports and ordinary defaults
with the minimum peers, 1.4.2 and 0.3.328. Keep the full external consumer and both Node
versions' release checks.

Stop here for candidate preparation. Only after separate authorization, follow the
[routine release](#routine-release). Recheck ownership, empty stage queues and the existing
GitHub publisher for all seventeen packages. Read the versions and tags for those names
and the three removed names below. Stop on a failed or empty lookup or an existing `0.5.5`.
Use `v0.5.5` for the approved tag and verify the full set on `beta` before any separately
approved promotion.

## Coordinated 0.5.3 baseline

Keep the `v0.5.3` checkout and its lockfile as the comparison for ordinary Codex behavior.
The [0.5.3 guide](UPGRADING-TO-0.5.3.md) covers authentication and sandbox changes.

## Coordinated 0.5.2 release

All seventeen packages shipped at 0.5.2. Use the matching `v0.5.2` checkout and
[upgrade guide](UPGRADING-TO-0.5.2.md) for the Claude Code changes. The recorded versions
are independent of the public replay samples.

## Coordinated 0.5.1 release

The 0.5.1 patch covered Cursor. See the
[changelog](CHANGELOG.md#051---2026-12-14) and [upgrade guide](UPGRADING-TO-0.5.1.md).
Use the matching `v0.5.1` checkout for work on that release.

## Coordinated 0.5.0 release

Coordinated `0.5.0` was published across seventeen packages under npm `beta` and `latest`: the native harness
providers, `@agen-ai/provider-kit` and `@agen-ai/agent-host`, with a generic ACP provider that uses standard ACP
mappings. Read [UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md) and the
[stable release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.5.0) before upgrading the complete package family. The removed
`0.4.14` names and `@agen-ai/provider-opencode@0.4.14` are deprecated on npm.

The preceding coordinated `0.4.14` was published across fourteen packages. Use the matching `v0.4.14` checkout
when recovering that fourteen-package release. It introduces explicit approval policies, owned
Grok/Claude/OpenCode providers and Agent Protocol V14 token-usage telemetry. Read [UPGRADING-TO-0.4.14.md](UPGRADING-TO-0.4.14.md) and the
[stable release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.14).
The preceding `0.4.13` is the ten-package V13 release; its immutable archives and qualification
records remain historical.

The 17-package set is the ten retained packages, `@agen-ai/provider-kit`, `@agen-ai/agent-host` and the five
native providers. The changes for that release are in the
[changelog](CHANGELOG.md#050---2026-12-11) and [UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md). For the
separately authorized `0.5.0` release, the owner decided and recorded:

1. The coordinated version, `0.5.0`. It is above `0.4.14` for every name, because
   `@agen-ai/provider-opencode@0.4.14` already exists on npm as the removed controlled design. A later version
   changes the literal in every package manifest, the repository and boundary checks and the consumer proof's
   caret ranges together. Immediately before publication, read registry state again for the 17 names and the
   three removed ones (`npm view <name> versions --json` and `npm view <name> dist-tags --json`):
   - each of the 17 names and the three removed names answers, and none lists the version;
   - any other error (authorization, network or registry) stops the release until it is understood. A failed
     or empty lookup never shows that a version is free.
2. Initial setup and trusted publishing for the six names new to npm: `@agen-ai/provider-kit`,
   `@agen-ai/agent-host`, `@agen-ai/provider-codex`, `@agen-ai/provider-grok-build`,
   `@agen-ai/provider-cursor` and `@agen-ai/provider-claude-code`, following
   [Bootstrap a new package safely](#bootstrap-a-new-package-safely). Their trusted publishers were created
   with `--allow-publish`; npm records publish and staging permission for them, as for the eleven earlier names.
3. npm deprecation messages for the removed `0.4.14` names `@agen-ai/provider-claude`,
   `@agen-ai/provider-grok` and `@agen-ai/provider-tools`, and for `@agen-ai/provider-opencode@0.4.14`.
4. The licenses and attribution of the recorded harness traffic the providers' `./testing` entries ship, and
   what ships.
5. The npm tag and the release workflow inputs.
6. The public repository push and tag, as their own authorization.

At `0.5.0` publication, all seventeen names had verified registry ownership and trusted publishers. The six new
names completed initial setup, and their temporary unpublished stages were rejected only after the
real `0.5.0` archives and provenance passed readback. At that readback every stage queue was empty and every
trusted-publisher relationship intact. Anonymous registry reads establish neither today; inspect both with the
maintainer account before a future publication. Source preparation alone does not authorize
publication. A future separately authorized release inspects the existing setup of all seventeen names and
publishes the complete reviewed set in dependency order:

1. `@agen-ai/validation`
2. `@agen-ai/agent-protocol`
3. `@agen-ai/agent-runtime`
4. `@agen-ai/agent-orchestration` (optional managed delegation, tools, completion and storage contracts)
5. `@agen-ai/acp-transport` (independent optional transport)
6. `@agen-ai/provider-acp` (optional local-process and injected-stream provider)
7. `@agen-ai/acp-registry` (optional catalog planning, verified installation and retained launch)
8. `@agen-ai/agent-history` (optional native catalogs, transcripts, search and explicit saved-session management)
9. `@agen-ai/sandbox` (optional neutral sandbox lifecycle, processes, files and explicit ACP bridge)
10. `@agen-ai/sandbox-docker` (optional local Docker execution backend)
11. `@agen-ai/provider-kit` (shared native provider helpers)
12. `@agen-ai/agent-host` (standalone provider session host)
13. `@agen-ai/provider-codex` (native Codex provider)
14. `@agen-ai/provider-grok-build` (native Grok Build provider)
15. `@agen-ai/provider-opencode` (native OpenCode provider)
16. `@agen-ai/provider-cursor` (native Cursor provider)
17. `@agen-ai/provider-claude-code` (native Claude Code provider)

The coordinated `0.4.8` release retains Agent Protocol V13 and recovery v3 from `0.4.7`; coordinated Desktop owners use separate v7 backend identities. Preserve the historical seven-package
`0.4.3`/V12 release, earlier `0.4.2`/V12,
`0.4.1`/V11 and `0.4.0`/V10 releases and their historical evidence. Verify current
registry versions and dist-tags before starting or resuming any separately authorized release.
Source preparation and local validation do not authorize publication, public-repository push,
tag creation, dist-tag changes or host deployment. Review
[UPGRADING-TO-0.4.12.md](UPGRADING-TO-0.4.12.md) for the preceding Resource Saver release,
[UPGRADING-TO-0.4.11.md](UPGRADING-TO-0.4.11.md) for CONNECT metadata,
[UPGRADING-TO-0.4.10.md](UPGRADING-TO-0.4.10.md) for administrative recovery,
[UPGRADING-TO-0.4.9.md](UPGRADING-TO-0.4.9.md) for original-owner cleanup retry,
[UPGRADING-TO-0.4.8.md](UPGRADING-TO-0.4.8.md) for coordinator adoption,
[UPGRADING-TO-0.4.7.md](UPGRADING-TO-0.4.7.md) for the preceding authentication-parity release,
[UPGRADING-TO-0.4.6.md](UPGRADING-TO-0.4.6.md) for the preceding credential-reuse release,
[UPGRADING-TO-0.4.5.md](UPGRADING-TO-0.4.5.md) for the preceding sandbox capability update,
[UPGRADING-TO-0.4.4.md](UPGRADING-TO-0.4.4.md) for the preceding ten-package release,
[UPGRADING-TO-0.4.3.md](UPGRADING-TO-0.4.3.md) for the published patch,
[MIGRATING-TO-0.4.2.md](MIGRATING-TO-0.4.2.md) for the V12 boundary and
[MIGRATING-TO-0.4.md](MIGRATING-TO-0.4.md) when upgrading from `0.3.1`.

At `0.5.0` publication, all seventeen packages had configured npm trusted publishers for this repository's
`release.yml` workflow with publication and staging permissions. GitHub Actions
receives a short-lived npm credential through OIDC, and npm attaches provenance to workflow
releases. The separately authorized initial setup for `@agen-ai/agent-history`, `@agen-ai/sandbox` and `@agen-ai/sandbox-docker`, including
temporary-stage cleanup, is complete, as is the setup of the six names new in `0.5.0`. Before a future
publication, inspect all seventeen relationships with an authenticated `npm trust list <package>` (see
[Package setup status](#package-setup-status)). Source checks do not create or modify those relationships;
future trust changes, publication and dist-tag promotion retain their separate authorization.

## Source preparation

Prepare and review all 17 source package manifests, public exports, dependency ranges, licenses, README
files, migration notes and changelog from the same source revision. Keep the core dependency rules
unchanged and make optional orchestration/ACP/history/sandbox dependencies explicit. The public root is private
and is never published as an additional package.

From a clean standalone checkout, run `pnpm check`. It validates repository and release contracts,
generated schemas, builds, types, executable examples, package tests and the packed external
consumer. Registry installation fixtures require the documented Python/uv prerequisites; the
credentialless local, registry, direct-delegation and ACP-delegation workflows need no installed
agent or account. The process-launch examples retain their documented POSIX requirements.
The core-only `examples:lifecycle-interactions` walkthrough observes a live decision after opening,
uses its bound receipt and joins cleanup without a native process or model turn. It runs against
source and matching packed packages; it does not establish native effect or whole-workload cleanup.
The native-runner tests are also hermetic and run against both source and packed
packages. Installed-consumer proof covers the provider's default standard extension
policy, explicit rejection through the Node launcher, and actual managed completion
after an unknown extension request receives its correlated error response.
The public `examples:history` workflow and reusable browser compile and execute through packed
entrypoints, including a history-only consumer with execution packages and vendor peers absent.
Its explicitly configured Claude CLI is a separate native-reader example. Read the
[history source matrix](packages/agent-history/README.md#explicit-sources-and-qualification): exact
native evidence uses Linux x86_64 / Node 24.18.0, Cursor supports SDK JSONL/SQLite stores only,
Cursor cloud replay is unqualified after the sampled HTTP 410, and generic ACP is catalog-only.
Grok mutation evidence covers only the owned unauthenticated networkless local composition.
Source checks do not contact npm publication APIs.
The credential-free Docker lane is separate: supply the explicit local Engine and a new owned
output directory to `pnpm test:sandbox-integration --engine unix:///absolute/docker.sock --output /absolute/new/evidence`.
It provisions its own image and runs package integration plus the installed public sandbox example.
The ordinary `pnpm check` includes hermetic sandbox and CI-tooling tests and requires no Docker daemon.
The [sandbox walkthrough](examples/sandbox/README.md) documents admitted image metadata and exact
ownership; the [Docker package](packages/sandbox-docker/README.md#qualification-scope) records the
real backend tuple and separate four-turn Grok API-key evidence. Hosted Docker CI is configured
separately; retain its actual workflow result and exact inputs rather than inferring hosted
qualification from a local pass or package publication.
`node scripts/release/verify-release-set.mjs` additionally admits the exact coordinated source
inventory without publishing anything.

Retain the inspected source revision, complete 17-package archive set, package versions and
check results for release review. The workflow checks the archive inventory and retains the exact
17 tarballs with the source lockfile in a GitHub Actions artifact before its first publication,
rejecting missing, duplicate, foreign or mixed-version artifacts. Packing the same source twice can
order `package.json` dependency keys differently, so identify archives by their retained hashes, not
by a repack. Package checks and synthetic ACP examples establish source behavior; they do not
establish native agent, account, inference, installed-host or fleet qualification. Deployment remains
a separate operation. Do not describe local candidate validation as an end-to-end publication run.

## Publication sequence

Publication uploads remain sequential in dependency order after complete source/archive admission
and original artifact retention. After all uploads, exact registry publication checks run in batches
of at most three. Each batch joins every entered verifier even when one fails. Signature auditing
and stable promotion require the complete set to pass; an accepted upload is never proof of complete
attestation visibility. Recovery still inspects each existing version before skipping or uploading.

Overlap independent read-only checks and consumer preparation where possible. Reuse a completed
gate only for identical source, lockfile and relevant artifact identities. Documentation-only follow-up
changes receive focused checks. Record unrelated private CI results separately from SDK release gates.

Retain actual native qualification separately using the
[opt-in runner](examples/delegation/native/README.md). The prepared source has direct
and retained-binary Grok `1.0.50` Linux x86_64 evidence for its explicit API-key route
and `grok-4.3` / Low / observed default service-tier request mapping. Retained execution
proves installer exit and reopening in a fresh process. A registry receipt alone does
not establish authenticated tool use, and a successful model statement does not
establish admission or completion. Keep unsuccessful attempts and original report
identities intact. For later source changes, compare the exact execution inputs and
record the applicability of unchanged evidence; rerun affected native behavior only
when that comparison or the behavior change requires it. Default checks never run
the authenticated qualification command.

README changes alter package archive hashes even when runtime files are unchanged. Retain the
original native-used archives and compare every non-README packed payload, native configuration,
example and launcher input before recording applicability to newly packed documentation. Run a
fresh packed consumer proof for the new archives. An unchanged runtime does not relabel a prior
native run as having used the new archive or a repaired launcher; preserve both identities and
record any separate offline verification. Repeat authenticated inference only when affected
behavior or unresolved applicability calls for it.

The historical `0.4.1` lifecycle qualification covered grant, decline and pending-close through
the selected `grok-folder-trust-v1` create mapping. Its exact retained composition is Grok Build
`1.0.50` (`c58f321264ba`), executable SHA-256
`c80de0155706ff2d995623887b102f2d0abd2c62b2643dea3a0cebaf7dd724d5`, direct
`agent --no-leader stdio`, modern stable ACP `schema-v1.23.0`, API-key authentication, Linux
x86_64 kernel `7.0.0-38-generic`, Node `24.18.0`, systemd `259.5`, Bubblewrap `0.11.1` and the
frozen installed dependency/toolchain/network inputs. The explicitly supplied Linux owner had
64-task, 512 MiB and 180-second whole-service bounds. Each returned SDK close had an independent
same-cgroup empty checkpoint while the consumer remained alive, then host retirement without
external intervention. Grant has separate native-file effect proof; decline proves local acceptance
and absence of grant, without a separately attested acknowledgment or persisted denial.

Keep that native evidence separate from controlled wire/reference proof and fresh standalone
checks. Native wire correlation and prompt counts remain unobserved; frozen native consumers made
no SDK turn invocation. The native dependency closure included `fast-uri@3.1.8`, while the standalone
source retains its `fast-uri@3.1.0` override. Source documentation changes also change package archive
bytes. Record applicability by comparing behavior-bearing inputs, rather than presenting newly
packed `0.4.1` archives as the original native-qualified set. Source preparation does not qualify
other native/account/platform pairings, general model-turn resource sizing, interactive
materialization, root injected/shared connections, selected-profile resume/branch, outside-turn
forms/authentication, durable native recovery, SDK-managed remembered permissions or private execution.

The [typed Linux execution reference](examples/execution/linux/README.md) supplies a host-owned
`NodeAcpExecutionBoundary`; the default provider constructor supplies no implicit containment.
The optional sandbox packages provide a separately selected Docker profile through the explicit
`@agen-ai/sandbox/acp` bridge. The Linux reference selection rejects a missing
boundary before materialization. Review early handler registration, exact receipt meaning and
[retained startup/opening cleanup](MIGRATING-TO-0.4.1.md#retain-startup-and-opening-cleanup), including
`NodeAcpExecutionCleanupError` preserved through `AgentProviderRegistryError.cause`. A request terminal,
timeout or canceled wait never substitutes for successful native cleanup.

Retain separate durable-delivery qualification evidence when reviewing the SQLite reference. Follow
the [durable example instructions](examples/delegation/README.md#run-the-durable-qualification) in the
exact qualified Linux, Node `24.18.0`, SQLite `3.53.1` and local-filesystem environment:

```sh
pnpm build
pnpm typecheck:examples
pnpm test:examples:durable
```

Set `AGENT_SDK_DURABLE_TEST_ROOT` to an absolute qualified directory to include that matrix in the
packed external-consumer proof. General Node 22 support does not qualify the SQLite reference on
other environments. Completion inbox acceptance and parent dispatch must remain separate evidence;
crash recovery must not replay uncertain provider execution. These checks prepare SDK release
evidence, not application settings, product integration or provider registration.

## Package setup status

The seven existing package names completed npm setup and trusted-publisher configuration for
`0.4.0`, and the same relationships published `0.4.1`, `0.4.2` and `0.4.3`. Inspect those existing
relationships before a later authorized release; do not recreate them merely because the source
version changed. Their historical staging and publication evidence remains tied to the original
release.

`@agen-ai/agent-history`, `@agen-ai/sandbox` and `@agen-ai/sandbox-docker` were absent from those
releases. Their separately authorized initial setup and trusted-publisher verification completed
for `0.4.4`, and the temporary setup stages were removed. The four owned-provider-related names
completed their own setup and stage cleanup for `0.4.14`. Those fourteen relationships permitted
publication and staging at that release.
Inspect each relationship before a future release; setup for one name never establishes ownership
or trust for another. A new package still needs separately authorized setup; source preparation creates no registry stage or trust relationship.

Six names in the 17-package set had no earlier release and completed that setup before their first
publication in `0.5.0`: `@agen-ai/provider-kit`, `@agen-ai/agent-host`, `@agen-ai/provider-codex`,
`@agen-ai/provider-grok-build`, `@agen-ai/provider-cursor` and `@agen-ai/provider-claude-code`. Their setup
stages were rejected after the real `0.5.0` passed readback, and their relationships permit publication and staging.
`@agen-ai/provider-opencode` already exists with its reviewed relationship from `0.4.14`, where it published the
controlled design; `0.5.0` publishes its native design above that version, and
`@agen-ai/provider-opencode@0.4.14` is deprecated. The removed names
`@agen-ai/provider-claude`, `@agen-ai/provider-grok` and `@agen-ai/provider-tools` keep their published `0.4.14`
versions and relationships and are deprecated on npm.

### Bootstrap a new package safely

Use a distinct temporary setup version when staging a new name to configure ownership and trust.
Keep that setup stage unapproved until the real release version has published and its original
bytes and provenance pass readback. Staged and published versions share a unique version index,
so a pending setup stage must not use the version the workflow will publish. Reject the exact
setup stage only after the real version exists; then recheck the published version, empty stage
queue and trusted publisher. The 0.4.4 preparation observed missing package access and trust after
rejecting the last setup stage before first publication; do not rely on an empty placeholder to
retain that identity. See [npm's staging contract](https://docs.npmjs.com/cli/v11/commands/npm-stage/).

## Routine release

1. Obtain separate authorization for the exact release operation. Verify package setup/trust for
   all 17 names in the publication order. Inspect existing setup before a version bump. Review all package versions and
   release notes in the private source repository.
2. Export the approved SDK snapshot to this repository.
3. Merge the projection to `main` and wait for CI.
4. Tag the public commit as `v<version>` and push the tag.
5. Open **Actions**, choose **Publish to npm**, and run it from the version tag.
6. Publish the reviewed set on `beta` and verify it before promoting a stable release to `latest`.
   Prerelease builds remain on `beta` or `next`.
7. Verify all 17 registry entries, their provenance, and a clean registry consumer before any
   `latest` promotion.
8. When separately approved, sign in with the maintainer account and move `latest` to the exact
   verified version for all packages in the reviewed release. Create the GitHub release from the same tag.

Before anything is built for publication, the workflow runs the complete public check on the release
commit as the same shard matrix as `ci.yml`: discovery from `ci-shards.json`, every shard on Node 22 and
Node 24 through `ci-shard.yml`, and the two Node aggregates, which admit one completion record per shard
for the release commit's tree. The publish job starts only when all of them pass. It confirms that its
checkout has the checked tree, then builds and packs; it does not run the check again. Only the publish
job receives the npm OIDC credential; the check jobs' token can only read repository contents. If a
check job fails, that attempt has packed and uploaded nothing, but an earlier attempt or run may
already have published. While no upload has been accepted, use **Re-run all jobs**: each aggregate
admits only the records of its own run attempt. Once any upload has been accepted, do not rerun the
tag run, even where GitHub offers **Re-run failed jobs**: rerunning `publish` rebuilds and repacks,
and compares that new pack. Resolve any uncertain upload status first, then follow
[Reuse the original archives after a partial publication](#reuse-the-original-archives-after-a-partial-publication).

The ordinary workflow requires a version tag and rejects tags that do not match every package
version. A branch run is admitted only through the guarded recovery path below. Before
each publish it compares an existing version's normalized manifest, exact tarball bytes, requested
tag, and npm publish/provenance attestations with the intended artifact and release commit. A partial
retry skips only an exact match, and the completed workflow verifies registry signatures and
provenance cryptographically with `npm audit signatures`. Each post-publish verification makes up to
90 attempts at ten-second intervals, allowing a fifteen-minute polling window plus request time
for npm processing and registry/attestation visibility. A successful upload can remain unavailable
while npm processes it. If polling expires, confirm that accepted uploads have appeared and match
their intended artifacts before resuming; never blindly republish a version still being processed.

npm never permits the same package name and version to be published twice. If published bytes do
not match, stop and release a new patch version rather than overwriting or unpublishing casually.
Retain the original `npm-release-<tag>-attempt-<attempt>` artifact. A retry must compare against
those original bytes; do not infer identity from a fresh pack or replace an accepted upload.

If a tagged workflow fails because the workflow itself needs a non-package correction, commit that
correction to `main` without moving the tag. Dispatch the workflow from `main` with `release_ref`
set to the existing `v<version>` tag. Recovery is admitted only when every package-producing source,
manifest, lockfile, and consumer proof is byte-identical to the tag. An exact package published by
the original run retains the tag and resolved tag commit in its immutable provenance and is skipped;
packages first published by the recovery run identify the corrected `main` workflow commit. Never
use recovery to publish changed package sources under an existing version. With `release_ref` alone,
recovery runs the complete check on the `main` commit like a tag run, then builds and packs afresh, so
use it only while no upload has been accepted; after an accepted upload, reuse the original archives
as described next.

### Reuse the original archives after a partial publication

If any package version was accepted, retain its original pre-publication workflow artifact. For
an authorized workflow-only recovery, dispatch from `main` with `release_ref` set to the immutable
version tag and `original_artifact_id` set to that original artifact's numeric ID. For example,
`release_ref=v0.4.4` and `original_artifact_id=12577458147` identify the original attempt-2 archive
set. The helper admits only an artifact from the original tag run; if a recovery run restored tag
archives, keep using that original tag artifact's ID. If the first accepted package came from a fresh
pack by a `main` run (recovery with `release_ref` alone) and no admissible tag artifact holds those
bytes, stop: preserve the run and artifact IDs and what npm accepted, and obtain a separately reviewed
recovery decision. Never repack, and never relax the tag check in `scripts/release/artifact/metadata.mjs`.
The helper rejects artifact input on tag runs; ordinary tag releases continue to pack fresh archives.
Recovery preserves the original tag attempt's completed SDK qualification: that attempt packed and
retained the archives only after its check passed. Recovery therefore skips the check's
shard matrix and runs focused release-tooling tests instead of rebuilding or rerunning unchanged
SDK/native fixtures. Those tests and the release scripts run before any install, so they may load only
Node built-ins and relative files; `scripts/release/recovery-imports.test.mjs` rejects the common import
forms that would load a package.
All source guards, package/provenance inspections and signature verification remain in force;
restoration does not establish a new native qualification.

Restoration verifies the artifact's repository, original tag commit, release workflow and completed
run attempt, allowing a failed attempt that already published part of the set. It verifies GitHub's
ZIP digest, decodes only the 17 exact archives plus lockfile and export metadata into private
scratch, and compares retained metadata with the immutable tag rather than recovery `HEAD`.
Archives are admitted before a new `release` directory is created; existing destinations are
preserved. The helper admits ZIPs through 64 MiB and expanded contents through 512 MiB, with bounded
copying. These restoration budgets are release tooling limits, not SDK workload limits.

The new pre-publication artifact includes `release-artifact-receipt.json` with the original
artifact/run identity, digest, tagged metadata hashes and every restored archive hash. Its ordinary
root export metadata still describes the recovery checkout. No accepted archive is repacked.
Already published packages are skipped only after exact bytes, manifest, requested tag and
provenance pass the existing checks. New publications identify the corrected `main` workflow;
accepted original publications retain their original tag provenance. Keep the immutable tag fixed.

## Promoting an exact release to latest

The workflow uses npm trusted publishing for direct package publication. Promotion uses a maintainer-authenticated npm session
after the immutable version and provenance pass readback; the release does not request OIDC
dist-tag permission. All seventeen names have prior releases. Only after separate promotion
approval, set `VERSION` to the verified release and promote each package in publication order.

```sh
: "${VERSION:?Set VERSION to the exact approved release}"
npm dist-tag add "@agen-ai/validation@$VERSION" latest
npm dist-tag add "@agen-ai/agent-protocol@$VERSION" latest
npm dist-tag add "@agen-ai/agent-runtime@$VERSION" latest
npm dist-tag add "@agen-ai/agent-orchestration@$VERSION" latest
npm dist-tag add "@agen-ai/acp-transport@$VERSION" latest
npm dist-tag add "@agen-ai/provider-acp@$VERSION" latest
npm dist-tag add "@agen-ai/acp-registry@$VERSION" latest
npm dist-tag add "@agen-ai/agent-history@$VERSION" latest
npm dist-tag add "@agen-ai/sandbox@$VERSION" latest
npm dist-tag add "@agen-ai/sandbox-docker@$VERSION" latest
npm dist-tag add "@agen-ai/provider-kit@$VERSION" latest
npm dist-tag add "@agen-ai/agent-host@$VERSION" latest
npm dist-tag add "@agen-ai/provider-codex@$VERSION" latest
npm dist-tag add "@agen-ai/provider-grok-build@$VERSION" latest
npm dist-tag add "@agen-ai/provider-opencode@$VERSION" latest
npm dist-tag add "@agen-ai/provider-cursor@$VERSION" latest
npm dist-tag add "@agen-ai/provider-claude-code@$VERSION" latest
```

Run these commands one package at a time. Complete that command's browser authentication, wait
for its successful exit and read its tag back before starting the next package. Do not batch
authentication links or leave concurrent maintainer challenges pending. If a challenge expires,
read the package's current tag before generating a replacement for that package alone.

Read all 17 names' tags back after the commands, the six first-published names included:

```sh
for name in validation agent-protocol agent-runtime agent-orchestration acp-transport provider-acp \
  acp-registry agent-history sandbox sandbox-docker provider-kit agent-host provider-codex \
  provider-grok-build provider-opencode provider-cursor provider-claude-code; do
  npm view "@agen-ai/$name" dist-tags --json
done
```

A promotion changes package resolution, not tarball
bytes; `beta` may continue to select the same exact version. Readback must establish the intended version for both tags after promotion.
These commands remain a separately authorized release procedure, not a source-readiness step.

## Trusted publisher configuration

The following trust relationship is sufficient for direct `npm publish` in `release.yml`. All seventeen
relationships were verified at `0.5.0` publication. npm records publish and staging permission for each,
including the six names created with `--allow-publish` alone. Inspect them before a future release:

```text
Provider: GitHub Actions
GitHub owner: trevor-nichols
Repository: agenai-agent-sdk
Workflow: release.yml
Required permission: createPackage (publish)
Recorded permissions: createPackage, createStagedPackage
Dist-tag authority: none
```

The npm CLI can create missing relationships after each package exists. Inspect existing
relationships first; already configured packages do not need their trust recreated:

```sh
npm trust github @agen-ai/validation \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/agent-protocol \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/agent-runtime \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/agent-orchestration \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/acp-transport \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/provider-acp \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes

npm trust github @agen-ai/acp-registry \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes
```

Confirm each relationship with `npm trust list <package>`. The seven commands above and the
three below describe the original ten-package set. The four additional names also had reviewed
relationships at `0.4.14`, and the six names new in `0.5.0` were configured with the loop at the end of this section. These are reference commands for separately
authorized trust maintenance; do not recreate working relationships merely to prepare a release.
If an authorized repair is needed, preserve the reviewed repository/workflow/action and verify
that package explicitly:

```sh
npm trust github @agen-ai/agent-history \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes
npm trust list @agen-ai/agent-history

npm trust github @agen-ai/sandbox \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes
npm trust list @agen-ai/sandbox

npm trust github @agen-ai/sandbox-docker \
  --repo trevor-nichols/agenai-agent-sdk \
  --file release.yml \
  --allow-publish \
  --yes
npm trust list @agen-ai/sandbox-docker
```

The six names new in `0.5.0` were configured this way once each existed in its setup stage, staged with the
maintainer account. The real release needs only `--allow-publish`; npm also records staging permission:

```sh
for name in provider-kit agent-host provider-codex provider-grok-build provider-cursor provider-claude-code; do
  npm trust github "@agen-ai/$name" \
    --repo trevor-nichols/agenai-agent-sdk \
    --file release.yml \
    --allow-publish \
    --yes
  npm trust list "@agen-ai/$name"
done
```

These commands document trust maintenance; they do not grant permission to change it. The
`0.4.4` and `0.5.0` setups are complete. Future publication, trust changes, tag creation, promotion and deployment
remain separately authorized operations.
