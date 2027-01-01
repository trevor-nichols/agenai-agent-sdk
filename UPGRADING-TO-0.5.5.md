# Upgrading to 0.5.5

Use a [built checkout](README.md#work-from-source) or matching candidate archives until
publication. Keep every direct and transitive `@agen-ai` dependency at 0.5.5. All seventeen
packages retain Agent Protocol V14, sandbox recovery v3 and their public entrypoints.
The ordinary drivers and the existing Codex verification flow remain available.

## Decide what must be verified before input

Start with the [provider evidence table](docs/native-controls.md). A provider can accept a
preference without reporting its effect. A field that becomes visible only during a run
cannot be required before that run. Set `requireBeforeInput` to the observations your
application must have. Handle `unavailable` discovery and `rejected` preparation explicitly.

| Provider | Factory in the package's `/node` entrypoint | First decision |
| --- | --- | --- |
| [Codex](examples/native-controls/codex.ts) | `createCodexControlledProvider` | Require model and access at opening. Check the turn's reasoning effort later. |
| [Cursor](examples/native-controls/cursor.ts) | `createCursorControlledProvider` | Choose a concrete model and complete advertised variant, including Max state. |
| [Claude Code](examples/native-controls/claude-code.ts) | `createClaudeCodeControlledProvider` | Choose [approved sources](docs/harnesses/claude-code.md#register-claude-sources) per route. API keys require empty settings layers. Both routes require strict MCP. |
| [Grok Build](examples/native-controls/grok-build.ts) | `createGrokBuildControlledProvider` | Reserve a fresh UUID or opt in to an independently verified provider-assigned ID before discovery. |

Use a named import. An older installation missing the factory must stop before creating
a driver. Pass `version: 1`. The contract version describes the SDK API. Each provider
detects its native runtime independently. Cursor Local requires `@cursor/sdk >=1.4.2` and
Claude Code requires `@anthropic-ai/claude-agent-sdk >=0.3.328`. Keep the SDK peer
and the installed executable distinct when recording a result.

### Check peer declarations

With TypeScript 5.9.3, `strict`, `exactOptionalPropertyTypes` and library checking enabled,
two vendor declarations can affect a build.

- Cursor SDK 1.4.2 and 1.7.0 declare an incompatible optional result on `UnimplementedRun`
  (TS2420). The Cursor `/node` and `/testing` entrypoints expose native types. The root
  entrypoint works independently for receipt replay. Test the native imports in your
  application before adopting the driver with these compiler settings.
- Direct imports of Claude Agent SDK 0.3.328 and 0.3.358 with Zod 4.4.3 can report TS2707
  on `ZodPreprocess`. The AgenAI Claude entrypoints passed the same check. For applications
  importing the peer directly, check which Zod version that peer resolves. Its declarations
  passed with Zod 4.5.0 and 4.6.7 in isolated type checks.

## Approve the exact proposal

The [host example](examples/native-controls/host.ts) shows the full lifetime.

1. Materialize a private instance. Supply synchronous `readAuthority` and `readApproval`
   callbacks. Use a nonsecret authority revision and rotate it on account, route, settings,
   policy, executable or workspace changes. Return `null` to revoke authorization.
2. Call `discover` with the instance ID and the physical, canonical workspace directory.
   A preview in another directory cannot authorize this run. A probe can start a native
   process or create an empty session. Always dispose the owner.
3. Pass the returned discovery object to `prepare` with a new SDK session ID, the selected
   settings, required observations and a short expiry in milliseconds since the Unix epoch.
   Show the frozen `launch.proposal` to the authorized caller. For structured output,
   pass `output` to `prepare` and review `launch.readOutput()` alongside the proposal.
   Return the original `launch.approval` handle only for its approved scope.
   Copies and saved JSON have no authority.
4. Call `host.openSession` with the same instance, session ID and directory plus
   `launch.configuration`. Use `launch.interactionMode` for one text turn. A direct
   adapter uses `launch.sessionConfiguration`, `onBindingCreated` and one output reader.
   Only a pre-reserved direct Grok Trial can answer opening trust. Never auto-approve it.
   Keep consent current while answering native requests. The earlier of the launch
   expiry and the turn's optional `deadlineAt` limits dispatch and subsequent grants.
   Revocation or a change of authority also blocks pending grants after dispatch.
   Use an offered one-time refusal or cancel. Keep reading until the turn settles.
5. Record the native outcome. Close the session and dispose the instance even after an
   error. Read `launch.receipt()` again after cleanup. Preserve a failure or an outstanding
   obligation alongside the original outcome. An uncertain send requires investigation.
   Never replay it automatically.

For a [fresh Codex workspace](docs/harnesses/codex.md#approve-a-single-local-task), choose
`{ access: { kind: 'sandbox', mode: 'workspace-write' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' }`
alongside the selected model and reasoning effort. Use a dedicated approved home. Keep
the process pinned to the Trial directory. Do not add a project trust entry. If the menu
withholds workspace-write, stop. The caller owns isolation and changes to the directory
until cleanup finishes. For [Codex preferences](docs/harnesses/codex.md#choose-preferences-for-one-task),
check the selected model and mode. Bind an approved private model catalog to the
same authority for positive shell, verbosity and non-`none` summary choices.
For [named Codex profiles](docs/harnesses/codex.md#choose-a-named-permission-profile),
approve the offered ID and direct parent together. The revision 3 reader accepts
new, revision 2 and untagged Codex receipts.

For [Cursor Local](docs/harnesses/cursor.md#limits-cancellation-and-structured-tasks),
inspect `menu.runOptions` before selecting run limits, private callbacks or cancellation.
Approve a structured schema separately for the original turn. Use the revision 2
reader for new and untagged Cursor receipts.

For [Claude advanced options](docs/harnesses/claude-code.md#advanced-launch-options),
choose one compaction unit. Check sandbox readiness separately from permission mode.
A structured answer needs a separately approved schema at session opening. Treat a
filtered or unavailable result as unusable even when the native turn completed.
Handle `conversation_ended` as a provider failure. Preserve partial output and usage.
Choose `settingsDelivery` and `mcpServersDelivery` separately. The default is `argv`.
For `initialize`, require the corresponding native acknowledgment. Revision 4 distinguishes
permission rule listings from enforcement and retains the prior receipt readers.

For a [Grok compaction threshold](docs/harnesses/grok-build.md#approve-private-settings),
keep the approved private sources unchanged and require two matching idle reports.
The percentage alone cannot establish that compaction ran.

For [isolated Grok runs](docs/harnesses/grok-build.md#control-updates-during-an-isolated-trial),
approve `noAutoUpdate: true` at construction and in the Trial selection. This requires
private roots and leaves ordinary launches and persistent settings unchanged.

Grok receipt revision 6 adds built-in allowlists, registered sources and the
[native sandbox](docs/harnesses/grok-build.md#verify-a-native-sandbox). Review private
registrations and the host's process verification before discovery. Repeat both
choices on the Trial. Older receipt inventories retain their own field and value rules.

## Replay evidence

Import `parseCodexControlReceipt`, `parseCursorControlReceipt`, `parseClaudeCodeControlReceipt`
or `parseGrokBuildControlReceipt` from its provider package root. Parse saved JSON without
a running harness. Check the approved proposal, original identity, send status, individual
fields, invalidation, terminal result and cleanup separately. Authenticate stored evidence
in your application. Parsing validates consistency and cannot establish who wrote the record.
Keep the original receipt intact. The optional `schemaRevision` identifies a provider's
field inventory. Earlier records omit it. The separate `revision` counts observations.
Prior `codex.turn_selection.v1` and `cursor.run_selection.v1` records still use their original readers.

## Scope of the candidate checks

The scripted checks cover successful choices and refusals for all four providers.
They include Codex preferences and fresh workspaces, structured results with Cursor
SDK 1.7.0 and Claude Agent SDK 0.3.358, and both Grok identity paths. At the minimum
peer versions the installed check covers imports and default behavior only.

In an earlier 0.5.5 candidate on macOS arm64, an API-key Task completed with Codex 0.180.0
in a fresh workspace-write sandbox. The private configuration stayed unchanged. Claude
Agent SDK 0.3.358 with CLI 2.1.358 reported the requested model, effort and permission
mode. These observations do not establish login-route behavior or enforcement of every
setting. Cursor 1.7.0 exposed shared aliases during discovery. A later archive set completed
one API-key Task using a unique canonical model ID and a complete variant. These checks
cover separate builds. Grok Build 2.0.31 returned a different UUID during a caller-reserved
probe. Its cleanup was unconfirmed. Never retry that reservation or close an unverified ID.

For an isolated Grok home and workspace, select `sessionIdentity: 'provider-assigned'` at
construction and in the approved selection. Require `sessionIdentity` before input and omit
`reservationId`. Compare the verified binding to `receipt.ids.sessionId` and keep the
application's session ID separate. The default still requires exact reservation equality.
See the [Grok guide](docs/harnesses/grok-build.md#approve-one-reserved-session).

## Verify the candidate

From this standalone checkout, use a fresh, absolute physical output path outside the
repository. The profile requires the workspace lockfile. Keep the entire output together.

```sh
proof="$(mktemp -d "$(pwd -P)/../controls.XXXXXXXX")"
proof="$(cd "$proof" && pwd -P)/installed"
pnpm test:external-consumer --profile native-controls --output "$proof"
node "$proof/consumer/dist/replay.js"
(cd "$proof" && shasum -a 256 -c packages.sha256)
node scripts/release/verify-release-set.mjs --release-ref refs/tags/v0.5.5 \
  --release-directory "$proof/packs"
```

The focused profile packs the coordinated family, installs selected packages from those
archives and exercises scripted provider exchanges. It verifies consumer wiring and
offline replay. Live account support depends on the specific installed harness, policy,
platform, funding route and model. Record those observations independently. Follow the
[release procedure](RELEASING.md) for distribution.

To roll back, stop new controlled launches, drain existing work and settle owned cleanup.
Keep the receipt readers available and restore the previous installed family together.
