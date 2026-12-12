# Explicit approval policies

This example teaches the runtime's approval-policy contract with a credential-free fixture. It
runs no model, native harness or container. No provider package in this repository advertises
approval-policy support; an adapter you write declares the policies its harness natively offers.

## Run it

From the standalone SDK checkout:

```bash
pnpm examples:approval-policy
pnpm test:examples:approval-policy
```

The [walkthrough](walkthrough.ts) uses public entrypoints and an explicitly labeled teaching
adapter. It displays support, requested policy and effective policy for omission, explicit
`host`, `provider_auto_review` and `provider_bypass`. Each selected-policy fixture still emits a
genuine host approval. The example selects the exact offered once-only consequence, waits for
its delivery receipt, drains the sole reader, closes the original session and disposes its registry.
It then independently reads a marker written by the fixture. A separate denied row proves marker
absence. This demonstrates request handling and actual bounded filesystem effects; no native AI
review is simulated or asserted.

A separate unwrapped generic ACP fixture rejects explicit auto-review before opening a session,
sending a prompt or writing its marker. Omission then completes normally. Accepting ACP metadata
does not confer normalized policy support.

The default command releases its temporary directory. To inspect fixture effects yourself, call
`runApprovalPolicyWalkthrough({ artifactDirectory: absoluteFreshDirectory })` from
`walkthrough.ts`; the directory must not exist and becomes yours to remove.

## Choose policy independently from authority

| Choice | Contract |
| --- | --- |
| Omission | Preserve existing provider behavior without asserting an effective policy. |
| `host` | Explicitly select the provider's supported host approval behavior. |
| `provider_accept_edits` | Automatically permit qualified structured workspace edits while every command and other restricted action retains exact host approval. |
| `provider_auto_review` | Native review applies to eligible actions; native preapprovals, denials and residual host requests remain meaningful. |
| `provider_bypass` | Native approval bypass applies within the existing filesystem, network and host-tool authority. |

Read `instance.adapter.approvalPolicy` and its operation-specific descriptors. After opening with
an explicit supported selection, inspect `session.approvalPolicy.policy` and `.verification`;
omission leaves that result absent. The validated runtime refuses an unsupported explicit
selection, a missing confirmation or a mismatched result. It does not silently switch policies.
See the [runtime contract](../../packages/agent-runtime/README.md#select-an-approval-policy) for
the exact public names and error codes.

## Implement it in an adapter

Map each policy to the harness's own matching mode and advertise only the policies that have one.
When no native mode meets a policy's meaning above, report that policy as unsupported so
applications can hide the option. Do not replace native tools or restrict the harness to
manufacture a policy it does not offer.

Report `verification: 'native_observation'` when the adapter sets the native mode and observes the
harness confirm it. `controlled_configuration` is for a composition whose configuration the adapter
fixes and verifies before launch. The fixture in this example reports `controlled_configuration`
as its own synthetic result, never as native evidence.

Keep consuming the original output stream. Answer residual approvals only by exact offered ID and
consequence, and retain the original cleanup owner after an uncertain result. Auto-review and bypass
do not answer forms or mandatory questions on your behalf. `generateObject` may still require
`onRequest`; without it a request produces `interaction_required`.
