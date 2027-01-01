# Contributing

Thanks for taking the time to work on the AgenAI Agent SDK.

## Before opening a change

For a bug, please include the package version, Node.js version, a small reproduction, and the
behavior you expected. For an API proposal, describe the provider behavior that does not fit the
current contract. Concrete adapter examples are especially useful.

Security reports should follow [SECURITY.md](SECURITY.md) instead of using a public issue.

## Local setup

The repository requires Node.js 22 or newer and pnpm 11.7.0. The complete local qualification
lane runs on Linux and also requires npm, Python 3.14.4 and uv 0.11.28. These tools install
controlled, locally generated package fixtures with network access and install scripts disabled;
the checks do not authenticate with an agent or submit inference requests. CI exercises Node 22
and 24 with these prerequisites.

```sh
corepack enable
pnpm install
pnpm check
```

The workspace pins `tsup@8.5.0` and its `esbuild@0.25.10` compiler to the inspected source
build chain. `check:repository` verifies the installed versions for every package. Upgrade these
pins deliberately with rebuilt artifact comparisons and affected qualification; a compatible
dependency range does not guarantee identical JavaScript output. Retain the destination's own
lockfile and use `pnpm install --frozen-lockfile` for subsequent validation.

`pnpm test:external-consumer` builds and packs all seventeen candidate packages, installs those tarballs in an
independent temporary workspace, and compiles their emitted declarations. Its process fixtures
exercise registry plans, binary/npm/uv installation, retained offline launch, permission
continuation, session-lifetime decisions, retained startup/opening cleanup, cancellation, malformed
peers and slow consumers. The fixture sources are part of
this public projection, so the proof can run without access to the private monorepo. It also
compiles and executes the public history examples across isolated native-store compositions,
including a history-only installation without execution packages or vendor peers. The recorded
native history evidence uses Linux x86_64 / Node 24.18.0; the Cursor constructor additionally
requires Node >=22.13. Ordinary portable checks do not broaden that native qualification.

For Codex, keep the [ordinary and verified driver checks](UPGRADING-TO-0.5.4.md#verify-the-candidate)
separate. Exercise public entrypoints with scripted peers, count task writes on refusal
and parse saved evidence without starting a CLI. Keep live checks outside this suite.

Sandbox package checks are hermetic and need no Docker daemon or provider credentials. Real
backend checks are an explicit separate lane:

```sh
pnpm test:sandbox-integration \
  --engine unix:///var/run/docker.sock \
  --output /absolute/new/evidence
```

That lane explicitly pulls its pinned fixture source if absent, prepares an owned image, runs
Docker integration and the installed [public sandbox example](examples/sandbox/README.md), and
makes no model request. Its runner owns this fixture preparation; the backend itself never pulls
or builds images.
The local Engine/profile prerequisites, admitted image environment and exact native evidence
scope are documented in [the Docker package](packages/sandbox-docker/README.md). Do not infer
hosted CI success from its configured workflow; no hosted Docker result is recorded. Preserve
original operation/cleanup failures and exact resource identities when changing lifecycle code.
Recovery is cleanup-only, and uncertain command outcomes must never be replayed automatically.

Current source has seventeen coordinated packages with Agent Protocol V14, all declaring `0.5.5`.
The set includes the ten retained packages, `@agen-ai/provider-kit`, `@agen-ai/agent-host` and the five native providers. The
published `0.4.14` family had fourteen names: the ten retained packages and the four controlled providers
`@agen-ai/provider-claude`, `@agen-ai/provider-grok`, `@agen-ai/provider-opencode` and
`@agen-ai/provider-tools`. The native providers supersede them, and `@agen-ai/provider-opencode` keeps its name
with the native design; see [UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md). Run the
guides' code against a matching built checkout; the [getting-started guide](docs/getting-started.md) starts with
an offline run.
Use the [0.4.13 upgrade guide](UPGRADING-TO-0.4.13.md) for coordinator store reporting and the
coordinator helper rebuild, the [0.4.12 upgrade guide](UPGRADING-TO-0.4.12.md) for the Desktop
coordinator patch and the
[0.4.11 upgrade guide](UPGRADING-TO-0.4.11.md) for CONNECT compatibility, explicit helper
rebuilding and the exact no-Task native catalog qualification scope.
The [0.4.10 upgrade guide](UPGRADING-TO-0.4.10.md) and [recovery runbook](examples/sandbox/recovery/README.md)
explain the explicit cleanup-only controller and exact native qualification scope.
Read [UPGRADING-TO-0.4.9.md](UPGRADING-TO-0.4.9.md) for the cleanup patch and [UPGRADING-TO-0.4.8.md](UPGRADING-TO-0.4.8.md) for coordinator adoption and [UPGRADING-TO-0.4.5.md](UPGRADING-TO-0.4.5.md) for recovery migration,
and [UPGRADING-TO-0.4.4.md](UPGRADING-TO-0.4.4.md) for the published history and sandbox setup,
and [MIGRATING-TO-0.4.2.md](MIGRATING-TO-0.4.2.md) before changing V12 lifecycle behavior.
Earlier `0.4.1` artifacts retain V11.
After building, `pnpm examples:lifecycle-interactions` runs the generic core-only walkthrough:
an early handler receives a setup question, opening returns while it is pending, a bound response
settles it and cleanup joins without starting a model turn. Turn requests have the separate
`pnpm examples:live-request-output` walkthrough.

Keep adapter support exact per phase, opening operation and request kind. Outside-turn decisions
need one exclusive producer owner, an early host handler and honest delivery receipts; request
terminality does not establish native effect or cleanup. The optional selected Node mapping
requires a host-supplied execution boundary before materialization. Its
[typed Linux reference](examples/execution/linux/README.md) has separate OS/tooling and ownership
prerequisites. Ordinary checks are credentialless and do not perform authenticated native
qualification. Preserve the exact native evidence and its frozen dependency tuple separately from
new source and packed checks; neither a matching version nor a newly packed archive transfers
that qualification automatically.

Keep changes focused and add tests for contract or lifecycle behavior. Public entrypoints are
explicit, so a new public module also needs a deliberate package export. Avoid adding product
identity, authorization, persistence, billing, or provider credentials to the neutral contracts.

## macOS

`pnpm check` passes only on Linux x86_64, where CI runs it. On macOS it stops at
`test:sandbox-scalability:tooling`, which reads `/proc`, and the native delegation tests that
`test:examples:native` and `test:external-consumer` run also need Linux x86_64.

On macOS, `pnpm build`, `pnpm typecheck:packages` and each package suite in `test:unit` run, except
`@agen-ai/sandbox-docker`'s. Some of its controller tests use the default `linux-x64` Docker profile,
which refuses any controller other than Linux x86_64, so run its full suite on Linux x86_64. A few
suites skip tests that need Linux, most visibly `@agen-ai/agent-history`'s native-store tests. Run each
package suite on its own with a short `TMPDIR` under `/private/tmp`, which is how they are checked on
macOS:

```sh
export TMPDIR="$(mktemp -d /private/tmp/agen.XXXXXX)"
pnpm --filter @agen-ai/provider-codex test
```

## How changes reach this repository

The SDK is developed with its private AgenAI host integrations in a private monorepo. That
monorepo is the source authority, and this repository is a deterministic public projection of the
approved SDK packages.

Maintainers review public pull requests here, import accepted commits into the private authority,
run private integration checks, and export the resulting SDK snapshot back here. The public commit
may differ from the pull request commit because of that integration step. Maintainers preserve the
original contributor's name and email in the imported commit or add an appropriate `Co-authored-by`
trailer.

This workflow lets contributors work entirely in the public repository while keeping SDK and host
changes atomic for AgenAI.
