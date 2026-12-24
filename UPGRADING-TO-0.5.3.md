# Upgrading to 0.5.3

**Pending candidate.** Use a [built checkout](README.md#work-from-source) or matching local
archives for every direct and transitive `@agen-ai` dependency. After publication, upgrade
the installed family together and check your lockfile. The seventeen packages keep Agent
Protocol V14, sandbox recovery v3 and the same native SDK peer ranges.

## Offer native login choices

Read the [host authentication guide](packages/agent-host/README.md#authentication). Call
`host.listAuthenticationMethods(instanceId)` before offering a choice. An undefined result
means the provider uses flows only. An empty array means discovery found no available
method. When the user selects a method, pass its `flow` and `methodId` together to
`startAuthentication`. A flow alone still works for a unique choice or a native default.
Refresh the choices after a stale selection. Never retry a login automatically.

Keep prompts private. Clear them on cancellation, expiry or replacement and check the
account again before starting work. Claude Code's `claude_code_configuration_untraced`
diagnostic now has an empty `harnessLogs` list. It can fire before the provider knows
which strings in paths require masking. Keep displaying the warning.

OpenCode ties sign-out confirmation to the chosen account and refreshes account and model
state when a login might have saved credentials. Avoid concurrent changes by other clients.
A replacement with the same integration, credential ID and method can be indistinguishable.

## Migrate sandbox examples

The five task recipes now require explicit API keys. Replace any copied recipes and their
matching dependencies together. Follow the [per-provider migration table](examples/sandbox/authentication.md#migrate-copied-recipes)
to remove old token, file and export inputs. Local harness sign-in remains available.
The live Grok account catalog is unavailable until it can verify the account inside the guest.

For a trusted, single-user Linux x64 Engine, the [Codex device example](examples/sandbox/native-auth/README.md)
starts a new login inside a guest and preserves it in a private account volume. Use one
writer per account and keep the original journal. If a create may have reached Docker,
reconcile with the same owner and configuration before trying a new operation. Finish
recovery with this version before downgrading. Other guest sign-ins and persistent accounts
on Docker Desktop remain unsupported.

## Verify the candidate

Use a fresh install of the matching archives. Verify method selection, an older flow-only
call, cancellation and sign-out with disposable fixtures. On macOS the account store must
return `unavailable` before contacting Docker. On Linux, run the account integration tests
with an isolated Engine fixture. Treat existing login discovery, a new interactive sign-in
and a paid model turn as separate results. Never include credentials or challenge contents
in reports.

For the earlier Claude Code rate-limit changes, see [Upgrading to 0.5.2](UPGRADING-TO-0.5.2.md).
