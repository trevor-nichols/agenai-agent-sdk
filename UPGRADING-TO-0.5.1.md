# Upgrading to 0.5.1

Update every installed `@agen-ai` SDK package to `0.5.1` together and check the resolved versions
in your lockfile. The seventeen-package family keeps Agent Protocol V14 and sandbox recovery v3.
If you are moving from the controlled providers, first follow the
[0.5.0 migration](UPGRADING-TO-0.5.0.md). Other providers require no configuration changes.

## Choose how Cursor learns values to mask

Existing applications keep ambient discovery. To skip the adapter's credential-file reads,
project scans and access to browser login keys, set `credentialDiscovery: 'declared-only'`
on `createCursorProviderDriver`. Cursor still manages its login and can read its settings.
Changing `settingSources` has no effect on the adapter's discovery policy.

Before constructing the driver, check the [provider exports](packages/provider-cursor/README.md#before-creating-a-driver).
Older drivers can silently ignore the option and read stores during startup. Check readiness on
the instance that will run the session. Require an unambiguous authentication source if your
application only accepts browser sign-in.

This opt-in mode narrows masking. Tool output or model text can contain secrets the adapter
has never seen. Review the [masking rules](packages/provider-cursor/README.md#choose-credential-discovery)
and your logging policy before enabling it.

## Read the selection for the original prompt

Both discovery modes add evidence to the full `turn.completed` output for ordinary Cursor prompts.
If you log those outputs, review retention of native agent, run and request IDs and model parameters.
Consumers using only `onEvent` see the same portable events as before.

Use `onOutput` or the runtime iterator and pass the terminal output's `evidence` to
`parseCursorRunSelection`. Follow the [worked example](packages/provider-cursor/README.md#check-a-primary-run).
For comparisons, wait for successful settlement, require a single valid `reported` observation
and compare every required field. Omitted parameters and absent max mode are unknown. Reject
missing, invalid, conflicting or unavailable observations when the decision depends on them.
The report describes the SDK's selection for the original run. It cannot establish which
backend served a request.
