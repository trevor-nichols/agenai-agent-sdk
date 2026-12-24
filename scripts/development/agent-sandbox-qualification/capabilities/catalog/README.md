# Grok account catalog qualification

**Live qualification is unavailable.** The account catalog requires a verified
Grok account inside the guest and a confirmed refresh from
`https://cli-chat-proxy.grok.com/v1/models`. The SDK has no qualified guest
sign-in for this check. An xAI API key can fund API work, but an API model
listing cannot verify the account or its catalog.

Remove the old `selected_existing_account` manifest choice. Stop passing
`GROK_AUTH_PATH` or a host profile. Leave the original login untouched.
For local account use, sign in directly with Grok. For sandbox automation,
use the Grok example with a deliberately selected xAI API key.

The former `run.mjs --manifest … --consumer … --output …` command exits with
code 1 and reports `unsupported` with `guest_account_unavailable`. It reads no
manifests or credentials, creates no output directory, starts no Docker
workload and submits no model task. The previous native qualification remains
historical evidence for its recorded inputs.

## Run the offline checks

From the repository root, run the following command.

```sh
node --test scripts/development/agent-sandbox-qualification/capabilities/catalog/*.test.mjs scripts/development/agent-sandbox-qualification/capabilities/catalog/guest/*.test.mjs
```

The guest starts only the bundled scripted peer and uses a synthetic account
identity. The tests cover account mismatch, HTTP and prefetch event order,
fallback, late diagnostics, bounded output, cancellation and cleanup. They also
check installed SDK entrypoint resolution with local fixtures. Scripted results
cannot qualify a native launch or establish current model availability.
