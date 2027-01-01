# Troubleshooting

Every failure, warning and diagnostic the SDK reports carries a `reasonCode` (or `code`), and the prefix says who
reported it:

| Prefix | Reported by |
| --- | --- |
| `agent_host_` | `@agen-ai/agent-host` |
| `codex_` | `@agen-ai/provider-codex` |
| `grok_build_` | `@agen-ai/provider-grok-build` |
| `opencode_` | `@agen-ai/provider-opencode` |
| `cursor_` | `@agen-ai/provider-cursor` |
| `claude_code_` | `@agen-ai/provider-claude-code` |
| `harness_`, `provider_` | Shared helpers from `@agen-ai/provider-kit` that the providers use |

Codes appear in four places:

- a thrown `AgentHostError` (`error.code`, and `error.failure` with the provider's code, category and recovery);
- `runtime.warning` and `runtime.retrying` events in a turn, and an `AgentError` on a failed turn or operation;
- readiness diagnostics and `getAuthentication` states;
- each driver's `onDiagnostic` callback, which hears process failures and late reports that have no caller left.

This page starts with how to see what the harness is doing, then groups the codes you are most likely to meet by
symptom, and ends with every code each provider emits.

## See what the harness is doing

**Diagnostics.** Pass `onDiagnostic` to the provider's driver. Each harness process failure reaches it once, with
the reason code, exit code or signal, the number of stderr bytes and the harness's own log location, never the
harness's output:

```ts
const driver = createCodexProviderDriver({
  onDiagnostic: (diagnostic) => logger.warn(diagnostic.reasonCode, diagnostic),
});
```

**Harness stderr.** By default a provider drains the harness's stderr and only counts its bytes. To see it while you
debug, pass `stderr: 'inherit'`, or a callback that receives each chunk:

```ts
createCodexProviderDriver({ stderr: 'inherit' });
createOpenCodeProviderDriver({ stderr: (chunk) => debugLog.write(chunk) });
```

Codex and OpenCode replace the instance's known credentials in what they write or hand you in both forms, and Grok
Build's callback receives chunks after credential protection. With Grok Build and Claude Code, `'inherit'` hands the
harness's raw stream to your process, so the provider cannot redact it (Grok Build's diagnostics then report zero
stderr bytes). Cursor runs inside your process and has no separate stderr.

**Harness logs.** Each harness also writes its own logs:

| Harness | Log location |
| --- | --- |
| Codex | Codex's `log_dir`, else `<CODEX_HOME>/log` (`~/.codex/log`) |
| Grok Build | `$GROK_HOME/logs`, else `~/.grok/logs`; `GROK_LOG_FILE` overrides |
| OpenCode | `$XDG_DATA_HOME/opencode/log`, else `~/.local/share/opencode/log` |
| Claude Code | The location named in the diagnostic |

## Show harness text to other people

By default every provider publishes the harness's text exactly as the harness wrote it, with only the instance's
known credentials replaced by `[REDACTED]`. If your application shows that text to people other than the user who
owns the harness, pass a display policy. `createRedactingDisplayPolicy()` from `@agen-ai/provider-kit/node` redacts
values that look sensitive. Add `@agen-ai/provider-kit` as a direct dependency for this import:

```ts
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

const driver = createCodexProviderDriver({ displayPolicy: createRedactingDisplayPolicy() });
```

The policy sees display text only, once per value, before the provider shapes it. Identifiers, references, option
ids and protocol values never reach it, so a policy can never change which option an answer selects. When a policy
or a protocol bound changes the text of an approval or question, the provider publishes a warning (for example
`codex_request_display_changed`, `opencode_permission_display_altered`, `claude_code_request_display_altered`)
before `request.opened`, and every native option stays answerable. To protect secrets the provider cannot learn on
its own, list them in the driver option `extraSecretValues`.

## By symptom

### The harness is not found

| Code | Cause | Fix |
| --- | --- | --- |
| `codex_binary_missing` | No executable `codex` on the child's `PATH`. | Install Codex, or set `binaryPath`. |
| `grok_build_binary_not_found` | No executable `grok` on the child's `PATH`. | Install Grok Build, or set `binaryPath`. |
| readiness `missing_executable` (OpenCode) | No executable `opencode` on the child's `PATH`. | Install OpenCode, or set `binaryPath`. |
| `cursor_sdk_not_installed` | `@cursor/sdk` cannot be loaded. | Install it beside the provider. |
| `harness_process_spawn_failed` | The operating system refused to start the harness. | Check the path, permissions and architecture. |

The child's `PATH` is the one the harness receives: your environment, or `env` when you pass one.

### The harness version is newer than recorded, or unknown

| Code | Cause | Fix |
| --- | --- | --- |
| `harness_version_newer_than_recorded`, `codex_version_newer_than_recorded`, `grok_build_version_newer_than_recorded` | The installed harness is newer than the release the provider was recorded against. | Nothing. It is an advisory and the harness runs. |
| `harness_version_unknown`, `codex_version_unreported`, `grok_build_version_unreported`, `opencode_version_unreported` | The harness did not report a version the provider can compare. | Nothing, unless sessions also fail; then check the installation. |

No provider pins or restricts a harness version. Data a newer harness adds that the provider does not know is kept,
not dropped (see "Newer or unfamiliar harness data" below).

### Credentials are missing, or the harness is not signed in

| Code | Cause | Fix |
| --- | --- | --- |
| `codex_login_required` | Codex's home holds no login. | Run `codex login`, start a login flow, or use an API key. |
| `codex_api_key_refused` | Codex refused the configured key. | Check the key. |
| `grok_build_login_required` | Grok advertises no usable sign-in method. | Run `grok login`, start a login flow, or use an API key. |
| readiness `missing_credentials` (OpenCode) | OpenCode lists no connection and does not list the model's provider as active. | Run `opencode auth login`, start a login flow, or use `providerEnv`. |
| `cursor_sdk_authentication_failed` | Cursor refused the key or login. | Sign in again, or check the key. |
| `claude_code_login_required` | Claude Code reports no usable credential. | Run `claude auth login`, start the `terminal` flow, or use an API key. |
| `agent_host_authentication_unsupported` | The instance offers no harness login (for example it uses an API key). | Use the route the instance is configured for. |

The [getting-started guide](getting-started.md#3-sign-in) shows both sign-in routes, and each harness guide
explains where the harness keeps its login.

### Codex discovery returned unavailable

Check the [verified session requirements](../UPGRADING-TO-0.5.4.md#approve-a-session).
For `identity_unavailable`, confirm that the intended home supplies ChatGPT user and
workspace evidence or that the explicit key route reports API-key login. For `route_unverified`,
review provider settings, configuration layers and endpoint overrides. For `catalog_incomplete`,
look for incomplete pages or conflicting model menus. Stop on `account_changed` and obtain
fresh approval after reviewing the change. Never retry a task automatically.

### A credential appeared in published text

Codex, OpenCode, Cursor and Claude Code replace the credentials they read from the harness's stores, in the formats
its vendor writes and documents. Cursor and Codex skip adapter store searches in
`declared-only` mode. This reduces masking coverage and applies to all verified Codex
sessions. Treat arbitrary output as potentially sensitive in either mode.
If a value was published anyway:

1. Check the provider README's "Documented limitations":
   [Codex](../packages/provider-codex/README.md#documented-limitations),
   [OpenCode](../packages/provider-opencode/README.md#documented-limitations),
   [Cursor](../packages/provider-cursor/README.md#documented-limitations) or
   [Claude Code](../packages/provider-claude-code/README.md#documented-limitations). A value in a format only a hand
   edit produces, such as a number where the vendor writes text, is outside the masking.
2. Declare a value the provider cannot learn on its own in the driver option `extraSecretValues`. For Grok Build, set
   `credentialEnvKeys` for a custom `model.env_key`.
3. If other people see the text, also pass a display policy (see "Show harness text to other people" above).

### A sandbox rejects a login

If a task example rejects a token or file, [migrate that input](../examples/sandbox/authentication.md#migrate-copied-recipes).
Retain the original login. For the [Linux Codex device example](../examples/sandbox/native-auth/README.md),
`sign_in_required` means there is no usable account. Check `inspect` before creating a new one.
Wait for the owner on `busy`. On `needs_reconciliation`, run `reconcile` with the same directory
and images before any new work. Never switch to a different account or key automatically.

### A login flow does not finish

| Code | Cause | Fix |
| --- | --- | --- |
| `agent_host_authentication_in_progress` | Another login or sign-out is running on the instance. | Wait for it, or cancel it. |
| `agent_host_authentication_flow_unsupported` | The flow or selected method is unavailable or ambiguous. | Refresh `listAuthenticationMethods` and use the chosen flow and method ID. If discovery is unavailable, use `state.flows`. |
| `agent_host_authentication_incomplete` | The harness's login ended without a result. | Start the login again. |
| `agent_host_authentication_unsettled` | The harness has not confirmed the login or sign-out ended. | Call the error's `retryCleanup()`, which cancels again. |
| `codex_login_in_progress`, `grok_build_login_in_progress`, `opencode_login_in_progress` | Another program in this process is changing the same harness home. | Wait for it, or cancel it. |
| `codex_login_not_stored`, `grok_build_login_not_stored` | The harness reported success, but a fresh read shows no new login. | Run the login again. |

A login nobody completes is canceled natively after `limits.authenticationTimeoutMs` (five minutes by default) and
ends `expired`.

### An approval was canceled

When `onRequest` returns `null` or does not answer within `limits.requestTimeoutMs`, the host sends the harness's
own cancel for that request. That is a normal outcome, not an error. When `onRequest` throws, the host cancels the
same way, and `run` rejects with that error after the turn ends. If the harness refuses or cannot confirm a cancel, the host ends the turn natively and `run` rejects with `agent_host_request_unsettled`. Cursor
uses its own settings or explicitly selected [private handlers](harnesses/cursor.md#permission-modes-and-approvals).
Its Local callbacks do not route through Agent Host's public `onRequest`.

### A request or call timed out

| Code | Cause | Fix |
| --- | --- | --- |
| `agent_host_request_unsettled` | The harness did not settle a request answer or cancel, so the host ended the turn. | Retry the turn; check the harness's logs. |
| `codex_app_server_request_timeout` | Codex did not answer within `limits.requestTimeoutMs`. | Raise the limit for slow machines; check Codex's logs. |
| `codex_app_server_start_timeout`, `grok_build_process_start_timeout` | The harness did not start in time. | Raise `limits.processStartTimeoutMs`; check the harness's logs. |
| `grok_build_prompt_timeout` | Grok did not settle a prompt in time. | Check Grok's logs. |
| `claude_code_context_usage_unanswered` | Claude Code did not answer the context-usage read in time. | Nothing; the turn completed without the sample. |

### The harness process exited

| Code | Cause | Fix |
| --- | --- | --- |
| `harness_process_exited`, `codex_app_server_process_exited`, `grok_build_process_exited`, `opencode_process_exited` | The harness exited during a session. | Read the exit code, signal and log location in the diagnostic. |
| `codex_app_server_invalid_stdout` | Codex wrote a line that is not JSON. | Check Codex's logs; the diagnostic counts the line's bytes. |
| `harness_process_termination_failed`, `codex_app_server_shutdown_timeout` | The harness did not stop when asked. | Retry the cleanup; the error's `retryCleanup()` closes again. |

A harness failure fails only its own session or turn. Nothing is thrown into your application outside the session's
outputs.

### Configuration is refused

| Code | Cause | Fix |
| --- | --- | --- |
| `agent_host_configuration_invalid` | An unknown key, an option the catalog or the chosen model's menu does not offer, or an immutable field. | Choose from `listConfiguration`, using the chosen model's `dependentOptions` where it has them. |
| `agent_host_configuration_unavailable` | The provider publishes no catalog before a session. | Open the session with the harness defaults. |
| `codex_permission_profile_with_sandbox_mode` | Both a Codex permission profile and a sandbox mode were chosen. | Choose one. |
| `cursor_model_required` | Cursor's catalog has no Auto model for `cursor-default`. | Choose a model id. |
| `codex_plan_mode_unsupported`, `claude_code_plan_mode_not_applied`, `opencode_plan_agent_unrestorable` | The harness cannot run a plan turn from its current state. | See the harness guide. |
| `opencode_variant_not_offered`, `grok_build_effort_not_offered` | A newly selected variant or effort is not on the target model's menu when the selection is checked, for example after the catalog changed since it was listed. Nothing was written. Selecting the current value again is not refused. | List the configuration again and choose from the target model's entry. |

### A variant or effort was not sent after a model switch

| Code | Cause | Fix |
| --- | --- | --- |
| `opencode_variant_not_sent`, `grok_build_effort_not_sent` | A `runtime.warning` (at OpenCode's close, an `onDiagnostic` report): the model the write targets does not list the selected variant or effort, so the provider left it out and the harness applied its own handling. For the application's own choice it comes once per session, model and value. The selection stays and applies again for a model that lists it. The same code can accompany a put-back or a Grok rollback, whose own outcome is reported separately. | For a carried selection, nothing, or choose a value from the new model's entry. Beside a failed put-back or an uncertain rollback, follow that outcome's code. |

Codex keeps sending the selected effort and, from 0.168.0, corrects one the new model lacks itself; see the
[Codex guide](harnesses/codex.md#configuration).

### Capacity and idle limits

| Code | Cause | Fix |
| --- | --- | --- |
| `agent_host_capacity_exceeded` | `maxLiveSessions` or `maxLiveSessionsPerInstance` is reached. | Close a session, or raise the limit. |
| `agent_host_session_expired` | An idle-closed session's provider cannot resume it. | Open a new session. |
| `agent_host_turn_active` | The session is already running a turn. | Wait for it, or `interrupt` it. |
| `provider_startup_cleanup_capacity_exhausted` | Too many failed startups still owe cleanup. | Let them finish, or dispose the instance. |

After `idleTtlMs` without a turn, the host closes the native session and keeps its record; the next `run` resumes it.

### Images are refused

The shared image checks (`provider_image_*`) verify local image files before any byte reaches the harness:

| Code | Cause |
| --- | --- |
| `provider_image_input_unsupported`, `provider_image_source_unsupported`, `provider_image_only_unsupported` | The instance accepts no images, not that kind of source, or no image-only turn. |
| `provider_image_media_type_unsupported`, `provider_image_content_invalid` | The file is not one of the accepted formats, or its content does not match. |
| `provider_image_count_exceeded`, `provider_image_bytes_exceeded`, `provider_image_total_bytes_exceeded`, `provider_image_dimensions_exceeded`, `provider_image_pixels_exceeded` | The image is over one of the instance's input limits. |
| `provider_image_path_invalid`, `provider_image_file_unsafe`, `provider_image_file_changed`, `provider_image_integrity_mismatch` | The path is not a plain regular file, or the file changed while it was checked. |
| `provider_image_verification_aborted` | The turn was canceled while images were checked. |

Read the limits from the instance's input capability, or the [capability matrix](provider-capabilities.md). Some
providers add their own code when the current model takes no images (`opencode_image_input_unadvertised`,
`grok_build_image_input_unadvertised`, `codex_image_input_unsupported`).

### Windows

Windows is not supported. The providers rely on POSIX process groups to stop a harness and everything it started.
Run on macOS or Linux, or in a Linux container or virtual machine.

## Agent host codes

`AgentHostError.code` takes the values in `AGENT_HOST_ERROR_CODES`. Three codes in this table are not among them:
`agent_host_authentication_ended`, `agent_host_authentication_incomplete` and `agent_host_provider_failure`. They are
failure codes, carried in an error's `failure` or in an authentication state's `error`.

| Code | Cause | Fix |
| --- | --- | --- |
| `agent_host_instance_unknown` | No instance with that id is registered. | Check the `instances` passed to `createAgentHost`. |
| `agent_host_disposed` | The host is disposed. | Create a new host. |
| `agent_host_provider_failed` | The provider failed the operation; `error.failure` carries its code. | Look up the provider's code. |
| `agent_host_provider_failure` | The failure code used when a provider reported a failure without one. | Check the provider's diagnostics. |
| `agent_host_session_exists` | The session id is already open, or already has a stored record. | Resume it instead. |
| `agent_host_session_unknown` | No stored session has that id, or it belongs to another provider. | Check the id and the store. |
| `agent_host_session_closed` | The session is closed. | Open or resume a session. |
| `agent_host_session_expired` | The provider cannot resume the stored session. | Open a new session. |
| `agent_host_session_superseded` | Another acquisition took the session's record over. | Use the handle that resumed it. |
| `agent_host_session_unsettled` | Native work or cleanup for the session is still owned. | Retry that cleanup first. |
| `agent_host_turn_active` | A turn is already running on the session. | Wait, or interrupt it. |
| `agent_host_capacity_exceeded` | The live-session limit is reached. | Close a session, or raise the limit. |
| `agent_host_configuration_invalid` | The configuration choice is not offered. | Choose from `listConfiguration`. |
| `agent_host_configuration_unavailable` | The provider publishes no catalog before a session. | Open with the harness defaults. |
| `agent_host_request_unsettled` | The harness did not settle a request, so the turn was ended natively. | Retry the turn. |
| `agent_host_store_conflict` | Another owner holds the stored record. | Resume through the current owner. |
| `agent_host_store_failed` | The session store failed or returned a value the host cannot read. | Check the store. |
| `agent_host_authentication_unsupported` | The instance offers no harness login. | Use the configured route. |
| `agent_host_authentication_flow_unsupported` | The flow or selected method is unavailable or ambiguous. | Refresh `listAuthenticationMethods` and use the chosen flow and method ID. If discovery is unavailable, use `state.flows`. |
| `agent_host_authentication_flow_unknown` | The flow id is no longer active. | Read the current state. |
| `agent_host_authentication_in_progress` | A sign-in or sign-out is running on the instance. | Finish or cancel it. |
| `agent_host_authentication_input_unsupported` | The sign-in is not waiting for typed input. | Send input only while `interaction.acceptsInput`. |
| `agent_host_authentication_failed` | The harness refused the sign-in step; `error.failure` carries its code. | Look up the provider's code. |
| `agent_host_authentication_ended` | The sign-in ended before the harness confirmed the typed input. | Start the login again. |
| `agent_host_authentication_incomplete` | The harness's login ended without a result. | Start the login again. |
| `agent_host_authentication_unsettled` | The harness has not confirmed the sign-in or sign-out ended. | Call `retryCleanup()`. |

An `AgentHostCleanupError` is not a code of its own: it means native work may still be running, and its
`retryCleanup()` dispatches the next attempt. Keep it until a retry succeeds.

## Shared provider kit codes

Besides the image codes above, the helpers in `@agen-ai/provider-kit` report:

| Code | Cause |
| --- | --- |
| `harness_process_spawn_failed` | The harness could not be started. |
| `harness_process_stdio_unavailable` | The harness started without its standard streams. |
| `harness_process_exited` | The harness exited. |
| `harness_process_termination_failed` | The harness's process group did not stop when asked. |
| `harness_stderr_callback_failed` | Your `stderr` callback threw; the harness kept running. |
| `harness_version_newer_than_recorded` | The installed harness is newer than the recorded release (an advisory). |
| `harness_version_unknown` | The harness's version could not be compared (an advisory). |
| `provider_conversation_mismatch` | A stored binding names another native conversation than the harness reported. |
| `provider_environment_read_in_progress` | Another environment read is already running for the same scope. |
| `provider_environment_selection_capacity`, `provider_environment_selection_wait_deadline` | Too many environment selections are waiting, or one waited too long. |
| `provider_environment_control_deadline`, `provider_environment_control_retired`, `provider_environment_deadline_invalid`, `provider_environment_invalidation_exhausted` | An environment snapshot's control ended, was replaced, had an invalid deadline, or changed too often to read. |
| `provider_startup_cleanup_capacity_exhausted`, `provider_startup_cleanup_owner_disposed` | Cleanup of failed startups is full, or its owner was disposed. |

## What each kind of code means

The index at the end groups every provider code by topic. The topic is assigned from the code's name, and each
provider's package README describes its codes in context.

- **Late reports.** A caller stopped waiting (an abort, an iterator's `return()`, a deadline) before the harness
  settled the work. The provider still owns the native work and reports the harness's outcome once, through
  `onDiagnostic`, when it arrives. Nothing to fix; log it if you need to know how the work ended.
- **Application callbacks.** One of your callbacks (`onEvent`, `onOutput`, an observer, a display policy, a `stderr`
  callback) threw or rejected. The harness's work continued. Fix the callback.
- **Credential protection.** The provider replaced, withheld or could not trace text that may hold a credential, or
  a credential source took too long to read. Nothing to fix for a notice; list values the provider cannot learn in
  `extraSecretValues`.
- **Display and protocol bounds.** A display policy or an Agent Protocol limit changed, hid or cut text, or limited
  the options or fields shown. Every native option stays answerable. Show the warning to the person answering.
- **Harness version.** An advisory about the installed version. The harness runs.
- **Sign-in, sign-out and account.** See the sign-in sections above and the harness guide.
- **Newer or unfamiliar harness data.** The harness sent a field, message, item or value the provider does not know.
  The provider keeps the data (an `unknown` item, an ignored field reported once) and never reads an unknown value as
  success. Nothing to fix; a newer provider release records the new shape.
- **Errors and warnings the harness reported.** The harness's own error or warning (a rate or usage limit, a policy
  refusal, a model retry), passed through. Act on it as the harness's documentation says.
- **Not offered.** The installed harness, the route or the instance does not offer the operation. Check the
  [capability matrix](provider-capabilities.md), update the harness, or choose another route.
- **Bounded waits and unconfirmed work.** A bounded wait passed, or the harness did not confirm the work in time.
  Retry, or call the returned cleanup owner's `retryCleanup()`; raise the provider's `limits` on slow machines.
- **Environment reads.** Reading the harness's skills, plugins, agents, commands or MCP servers was refused, raced a
  change, or found the source changed. Read the environment again.
- **Harness process and transport.** Starting, talking to or stopping the harness process failed. Read the
  diagnostic's exit code, signal and log location.
- **Configuration.** A selection was refused, not applied, or could not be restored after a plan turn. Read the
  session's catalog and select again.
- **Approvals and questions.** An answer was invalid for the request, the request was no longer answerable, or its
  context was missing. Answer with one of the request's own options while it is open.
- **Images and input.** An image or content reference was refused, or a generated image could not be read.
- **Sessions, turns and operations.** A turn, steer, interrupt, compaction, fork, resume or subagent control was
  refused or failed. The message says which; many recover by retrying once the session is idle.
- **Malformed or out-of-bounds data.** The harness, or your input, sent data the provider could not accept as it is
  (a missing id, an invalid path, an oversized detail). The provider keeps what it can and reports the rest.

## Every provider code

This index lists the structured reason codes the five native providers emit, grouped by topic. Codes built from
provider categories or harness values appear as patterns.

### Codex

217 codes.

| Topic | Codes |
| --- | --- |
| Late reports | `codex_call_answered_after_wait`, `codex_call_not_sent_after_wait`, `codex_call_refused_after_wait`, `codex_call_unanswered_at_exit` |
| Application callbacks | `codex_application_callback_failed` |
| Credential protection | `codex_collaboration_identity_credential_learned`, `codex_collaboration_observation_credential_learned`, `codex_configuration_credentials_untraced`, `codex_credential_media_type_omitted`, `codex_credential_optional_reference_omitted`, `codex_credential_stores_not_reread`, `codex_decrypted_key_forms_pending`, `codex_decrypted_key_forms_untraced`, `codex_managed_permission_profile_credentials_undiscoverable` |
| Display and protocol bounds | `codex_app_server_held_stderr_truncated`, `codex_approval_options_limited`, `codex_item_final_content_truncated`, `codex_request_choices_limited`, `codex_request_display_changed` |
| Harness version | `codex_version_newer_than_recorded`, `codex_version_unrecognized`, `codex_version_unreported` |
| Newer or unfamiliar harness data | `codex_app_server_field_ignored`, `codex_app_server_message_ignored`, `codex_app_server_stdout_fragment_discarded`, `codex_collaboration_mode_model_unknown`, `codex_generated_resource_unknown`, `codex_item_repeat_dropped`, `codex_item_repeat_published_separately` |
| Sign-in, sign-out and account | `codex_account_unknown`, `codex_api_key_login_cleanup_failed`, `codex_api_key_login_completion_invalid`, `codex_api_key_login_notification_capacity`, `codex_api_key_login_refused`, `codex_api_key_login_response_invalid`, `codex_api_key_login_unsupported`, `codex_api_key_refused`, `codex_api_key_unconfirmed`, `codex_auth_missing`, `codex_auth_probe_unavailable`, `codex_auth_recovery_completed`, `codex_auth_recovery_started`, `codex_chatgpt_login_failed`, `codex_login_attempt_invalid`, `codex_login_cleanup_failed`, `codex_login_deadline_invalid`, `codex_login_flow_unsupported`, `codex_login_in_progress`, `codex_login_interrupted`, `codex_login_not_stored`, `codex_login_required`, `codex_login_start_failed`, `codex_login_start_invalid`, `codex_login_unavailable`, `codex_login_unsupported`, `codex_logout_failed`, `codex_logout_unsupported`, `codex_mcp_server_login_failed`, `codex_unauthorized` |
| Errors and warnings the harness reported | `codex_api_key_spend_limit_exceeded`, `codex_bad_request`, `codex_bio_policy`, `codex_configuration_warning`, `codex_context_window_exceeded`, `codex_cyber_policy`, `codex_deprecation_notice`, `codex_guardian_too_many_denials`, `codex_guardian_warning`, `codex_internal_server_error`, `codex_misalignment_policy_violation`, `codex_organization_spend_limit_exceeded`, `codex_project_spend_limit_exceeded`, `codex_rate_limit_exceeded`, `codex_realtime_error`, `codex_remote_control_error`, `codex_response_too_many_failed_attempts`, `codex_sandbox_error`, `codex_server_overloaded`, `codex_subagent_retrying`, `codex_thread_system_error`, `codex_usage_limit_exceeded`, `codex_warning` |
| Not offered | `codex_collaboration_control_unsupported`, `codex_collaboration_spawn_unsupported`, `codex_content_reference_unsupported`, `codex_context_compaction_unsupported`, `codex_dynamic_tool_unavailable`, `codex_effective_settings_unavailable`, `codex_environment_selection_unavailable`, `codex_environment_session_unavailable`, `codex_environment_source_unavailable`, `codex_image_input_unsupported`, `codex_model_probe_unavailable`, `codex_plan_mode_unsupported`, `codex_request_unavailable`, `codex_request_unsupported`, `codex_session_branch_unsupported`, `codex_session_resume_unsupported`, `codex_structured_output_unsupported`, `codex_turn_interrupt_unavailable`, `codex_turn_interrupt_unsupported`, `codex_turn_steer_active_turn_unavailable`, `codex_turn_steer_input_unsupported`, `codex_turn_steer_session_unavailable`, `codex_turn_steer_unsupported` |
| Bounded waits and unconfirmed work | `codex_app_server_handshake_timeout`, `codex_app_server_request_timeout`, `codex_app_server_shutdown_timeout`, `codex_app_server_start_timeout`, `codex_plan_mode_restore_unconfirmed`, `codex_reply_delivery_unconfirmed`, `codex_request_delivery_uncertain`, `codex_settings_restore_unconfirmed`, `codex_turn_steer_delivery_uncertain`, `codex_turn_steer_unconfirmed` |
| Environment reads | `codex_environment_changed_during_read`, `codex_environment_disconnected`, `codex_environment_read_in_progress`, `codex_environment_reference_capacity`, `codex_environment_revision_exhausted`, `codex_environment_scope_mismatch`, `codex_environment_selection_changed`, `codex_environment_selection_stale`, `codex_environment_source_changed`, `codex_environment_working_directory_invalid`, `codex_instance_environment_disposed`, `codex_skill_roots_observation_invalid`, `codex_skill_roots_response_invalid` |
| Harness process and transport | `codex_app_server_configuration_unread`, `codex_app_server_configuration_unread_at_exit`, `codex_app_server_error`, `codex_app_server_handshake_failed`, `codex_app_server_invalid_stdout`, `codex_app_server_process_error`, `codex_app_server_process_exited`, `codex_app_server_receive_aborted`, `codex_app_server_request_timeout_invalid`, `codex_app_server_shutdown_failed`, `codex_app_server_shutdown_timeout_invalid`, `codex_app_server_spawn_failed`, `codex_app_server_start_timeout_invalid`, `codex_app_server_startup_failed`, `codex_app_server_stderr_failed`, `codex_app_server_stdin_failed`, `codex_app_server_stdin_write_failed`, `codex_app_server_stdout_failed`, `codex_app_server_transport_closed`, `codex_binary_missing`, `codex_binary_path_not_absolute`, `codex_client_draining`, `codex_client_idle`, `codex_command_exit_code_invalid`, `codex_http_connection_failed`, `codex_mcp_server_startup_cancelled`, `codex_mcp_server_startup_failed`, `codex_response_stream_connection_failed`, `codex_response_stream_disconnected` |
| Configuration | `codex_collaboration_mode_list_malformed`, `codex_default_not_restored`, `codex_model_rerouted`, `codex_model_safety_buffering`, `codex_permission_profile_with_sandbox_mode`, `codex_plan_mode_not_restored`, `codex_request_interaction_mode_missing`, `codex_settings_not_applied`, `codex_settings_not_restored`, `codex_settings_restored` |
| Approvals and questions | `codex_approval_decisions_unread`, `codex_content_reference_resolution_mismatch`, `codex_request_answer_invalid`, `codex_request_canceled`, `codex_request_context_missing`, `codex_request_question_ids_shared` |
| Images and input | `codex_generated_image_not_published`, `codex_generated_image_not_regular`, `codex_generated_image_size_invalid`, `codex_generated_image_unread`, `codex_generated_image_unreadable`, `codex_image_generation_failed`, `codex_image_generation_usage_limit` |
| Sessions, turns and operations | `codex_active_turn_not_steerable`, `codex_context_compaction_failed`, `codex_review_report_invalid`, `codex_review_target_invalid`, `codex_session_budget_exceeded`, `codex_session_home_unbound`, `codex_strict_review_required`, `codex_subagent_error`, `codex_subagent_failed`, `codex_subagent_item_open`, `codex_thread_rollback_failed`, `codex_turn_data_before_start`, `codex_turn_interrupt_binding_mismatch`, `codex_turn_interrupt_rejected`, `codex_turn_interrupt_turn_ended`, `codex_turn_steer_binding_mismatch`, `codex_turn_steer_not_recorded`, `codex_turn_steer_not_sent`, `codex_turn_steer_pending`, `codex_turn_steer_receipt_mismatch`, `codex_turn_steer_rejected`, `codex_turn_steer_turn_mismatch`, `codex_turn_waiting_for_previous_turn`, `codex_working_directory_missing`, `codex_working_directory_not_absolute`, `codex_working_directory_not_directory`, `codex_working_directory_unreadable` |
| Malformed or out-of-bounds data | `codex_command_duration_invalid`, `codex_delta_item_id_missing`, `codex_file_change_details_oversized`, `codex_file_change_kind_invalid`, `codex_file_change_path_invalid`, `codex_file_changes_invalid`, `codex_structured_output_duplicate_final` |
| Other | `codex_generated_resource_changed`, `codex_inference_hook_denied`, `codex_pending_start_diagnostics_limit` |
| Code patterns | `codex_login_<status>_after_wait` and `codex_readiness_<status>` use provider outcomes. `codex_<type>_id_missing` uses the native item type. |

### Grok Build

190 codes.

| Topic | Codes |
| --- | --- |
| Harness version | `grok_build_acp_protocol_version_unsupported`, `grok_build_version_newer_than_recorded`, `grok_build_version_probe_failed`, `grok_build_version_unrecognized`, `grok_build_version_unreported` |
| Newer or unfamiliar harness data | `grok_build_acp_additive_envelope_field`, `grok_build_acp_additive_response_variant`, `grok_build_acp_additive_reverse_variant`, `grok_build_acp_additive_update_variant`, `grok_build_acp_unknown_extension_notification`, `grok_build_acp_unknown_prompt_stop_reason`, `grok_build_acp_unknown_reverse_method`, `grok_build_acp_unknown_session_notification`, `grok_build_acp_unknown_session_update`, `grok_build_acp_unknown_subagent_terminal_status`, `grok_build_compaction_stop_unknown`, `grok_build_idle_updates_dropped`, `grok_build_prompt_stop_unknown`, `grok_build_steer_receipt_unknown`, `grok_build_unmatched_response_ignored` |
| Sign-in, sign-out and account | `grok_build_account_probe_failed`, `grok_build_auth_method_unavailable`, `grok_build_authentication_unavailable`, `grok_build_billing_response_empty`, `grok_build_billing_response_oversized`, `grok_build_billing_timeout`, `grok_build_environment_discovery_has_no_invocation_authority`, `grok_build_login_attempt_reused`, `grok_build_login_failed`, `grok_build_login_in_progress`, `grok_build_login_not_stored`, `grok_build_login_required`, `grok_build_logout_account_changed`, `grok_build_logout_account_unknown`, `grok_build_logout_failed` |
| Errors and warnings the harness reported | `grok_build_compaction_limit_reached`, `grok_build_turn_execution_failed`, `grok_build_usage_limit_reached` |
| Mapped remote failures | `provider_authentication_required`, `provider_failed`, `provider_invalid_request`, `provider_protocol_error`, `provider_resource_not_found` |
| Not offered | `grok_build_collaboration_control_unsupported`, `grok_build_collaboration_spawn_unsupported`, `grok_build_content_update_unsupported`, `grok_build_effective_settings_unavailable`, `grok_build_environment_selection_unavailable`, `grok_build_environment_session_unavailable`, `grok_build_environment_source_unavailable`, `grok_build_fork_unsupported`, `grok_build_image_content_reference_unsupported`, `grok_build_image_input_unadvertised`, `grok_build_permission_option_unoffered`, `grok_build_plan_option_unoffered`, `grok_build_process_stdio_unavailable`, `grok_build_request_callback_unavailable`, `grok_build_session_load_unsupported`, `grok_build_trust_unavailable` |
| Bounded waits and unconfirmed work | `grok_build_compaction_cancel_timeout`, `grok_build_compaction_cancellation_unconfirmed`, `grok_build_configuration_outcome_uncertain`, `grok_build_configuration_timeout`, `grok_build_discovery_timeout`, `grok_build_environment_deadline_invalid`, `grok_build_environment_request_deadline`, `grok_build_mode_set_timeout`, `grok_build_permission_mode_not_confirmed`, `grok_build_process_group_termination_unconfirmed`, `grok_build_process_start_timeout`, `grok_build_prompt_timeout`, `grok_build_request_delivery_unconfirmed`, `grok_build_session_close_timeout`, `grok_build_session_close_unconfirmed`, `grok_build_session_info_timeout`, `grok_build_steer_timeout`, `grok_build_trust_delivery_uncertain`, `grok_build_turn_cancel_timeout` |
| Environment reads | `grok_build_discovery_failed`, `grok_build_environment_changed_during_read`, `grok_build_environment_cwd_mismatch`, `grok_build_environment_extent_invalid`, `grok_build_environment_materialization_changed`, `grok_build_environment_read_in_progress`, `grok_build_environment_reference_capacity`, `grok_build_environment_revision_exhausted`, `grok_build_environment_revision_invalid`, `grok_build_environment_selection_changed`, `grok_build_environment_selection_stale`, `grok_build_environment_session_invalid`, `grok_build_environment_session_mismatch`, `grok_build_environment_session_required`, `grok_build_environment_snapshot_bounds_unresolved`, `grok_build_environment_snapshot_missing`, `grok_build_environment_source_changed`, `grok_build_instance_environment_disposed` |
| Harness process and transport | `grok_build_acp_transport_failed`, `grok_build_binary_not_found`, `grok_build_binary_unusable`, `grok_build_configuration_requires_idle_session`, `grok_build_operation_requires_idle_session`, `grok_build_process_exited`, `grok_build_process_failed`, `grok_build_process_spawn_failed`, `grok_build_process_start_failed`, `grok_build_process_termination_failed`, `grok_build_provider_thread_observer_missing`, `grok_build_turn_failure_observer_failed` |
| Configuration | `grok_build_configuration_in_progress`, `grok_build_configuration_not_applied`, `grok_build_configuration_source_changed`, `grok_build_effort_not_offered`, `grok_build_effort_not_sent`, `grok_build_mode_superseded`, `grok_build_turn_mode_restore_failed`, `grok_default_not_restored` |
| Approvals and questions | `grok_build_content_reference_resolution_mismatch`, `grok_build_permission_option_ambiguous`, `grok_build_permission_options_invalid`, `grok_build_permission_resolution_invalid`, `grok_build_permission_session_invalid`, `grok_build_permission_tool_call_id_invalid`, `grok_build_plan_resolution_invalid`, `grok_build_question_resolution_invalid`, `grok_build_request_already_resolved`, `grok_build_request_context_missing`, `grok_build_request_publication_failed`, `grok_build_request_resolution_invalid`, `grok_build_request_turn_mismatch`, `grok_build_trust_option_invalid`, `grok_build_trust_resolution_invalid`, `grok_build_trust_workspace_invalid` |
| Images and input | `grok_build_content_reference_arguments_invalid` |
| Sessions, turns and operations | `grok_build_acp_session_binding_invalid`, `grok_build_acp_session_not_ready`, `grok_build_acp_session_phase_invalid`, `grok_build_cancel_grace_invalid`, `grok_build_collaboration_session_mismatch`, `grok_build_compaction_output_backlog_exceeded`, `grok_build_compaction_refused`, `grok_build_compaction_session_drift`, `grok_build_compaction_shape_invalid`, `grok_build_fork_anchor_invalid`, `grok_build_fork_binding_invalid`, `grok_build_operation_invocation_unqualified`, `grok_build_plan_invalid`, `grok_build_prompt_failed`, `grok_build_prompt_response_invalid`, `grok_build_prompt_settlement_missing`, `grok_build_provider_session_closed`, `grok_build_provider_thread_id_invalid`, `grok_build_resume_failed`, `grok_build_retained_turn_conflict`, `grok_build_retained_turn_scope_mismatch`, `grok_build_session_binding_mismatch`, `grok_build_session_cleanup_failed`, `grok_build_session_context_mismatch`, `grok_build_session_failure_watcher_failed`, `grok_build_session_mismatch`, `grok_build_session_runtime_disposed`, `grok_build_session_start_canceled`, `grok_build_session_start_conflict`, `grok_build_steer_no_active_turn`, `grok_build_subagent_failed`, `grok_build_turn_activation_invalid`, `grok_build_turn_admission_invalid`, `grok_build_turn_already_active`, `grok_build_turn_canceled`, `grok_build_turn_cleanup_failed`, `grok_build_turn_failure_route_invalid`, `grok_build_turn_lease_settled`, `grok_build_turn_prompt_invalid`, `grok_build_turn_publication_oversized`, `grok_build_turn_queue_canceled`, `grok_build_turn_queue_closed`, `grok_build_turn_queue_limit_invalid`, `grok_build_turn_queue_oversized`, `grok_build_turn_resume_invalid`, `grok_build_turn_route_conflict`, `grok_build_turn_router_closed` |
| Malformed or out-of-bounds data | `grok_build_mcp_tools_invalid`, `grok_build_message_id_invalid`, `grok_build_tool_call_id_invalid`, `grok_build_tool_snapshot_capacity_exceeded`, `grok_build_update_collection_invalid`, `grok_build_update_identity_invalid`, `grok_build_update_shape_invalid`, `grok_build_update_string_invalid` |
| Other | `grok_build_acp_protocol_failed`, `grok_build_help_probe_failed` |
| Built from a provider label | `grok_build_native_<label>_ambiguous` |

Closing a session can send the raw abort reason `grok_build_session_closed` to a starting turn. The structured
turn cancellation code is `grok_build_turn_canceled`.

### OpenCode

164 codes.

| Topic | Codes |
| --- | --- |
| Late reports | `opencode_ancestry_read_late`, `opencode_catalog_read_late`, `opencode_credential_read_late`, `opencode_login_outcome_unread`, `opencode_openapi_read_late`, `opencode_settings_restored_late`, `opencode_write_settled_unawaited` |
| Application callbacks | `opencode_application_callback_failed` |
| Credential protection | `opencode_background_service_untraced`, `opencode_credential_keys_pending`, `opencode_credential_learned_after_identity`, `opencode_credential_learned_after_publication`, `opencode_identifier_withheld`, `opencode_item_details_withheld`, `opencode_login_id_withheld`, `opencode_stderr_withheld` |
| Display and protocol bounds | `opencode_display_part_unpublished`, `opencode_form_display_altered`, `opencode_permission_display_altered`, `opencode_plan_truncated` |
| Harness version | `opencode_version_newer_than_recorded`, `opencode_version_unrecognized`, `opencode_version_unreported` |
| Newer or unfamiliar harness data | `opencode_content_reference_unknown`, `opencode_event_fragment_discarded`, `opencode_event_unrecognized`, `opencode_field_unrecognized`, `opencode_fork_anchor_unknown`, `opencode_step_finish_unknown`, `opencode_value_unrecognized` |
| Sign-in, sign-out and account | `opencode_login_attempt_lost`, `opencode_login_attempt_reused`, `opencode_login_failed`, `opencode_login_in_progress`, `opencode_login_method_unavailable`, `opencode_login_methods_unavailable`, `opencode_login_required`, `opencode_login_response_unrecognized`, `opencode_login_start_unconfirmed`, `opencode_login_unavailable`, `opencode_login_unconfirmed`, `opencode_mcp_server_needs_auth`, `opencode_server_unauthorized`, `opencode_sign_out_connection_unrecognized`, `opencode_sign_out_account_ambiguous`, `opencode_sign_out_in_progress`, `opencode_sign_out_integration_undetermined`, `opencode_sign_out_unavailable` |
| Errors and warnings the harness reported | `opencode_execution_failed`, `opencode_model_call_retrying`, `opencode_retry_action`, `opencode_step_content_filtered`, `opencode_step_failed`, `opencode_step_finish_error`, `opencode_step_output_limit`, `opencode_turn_execution_failed` |
| Not offered | `opencode_api_unavailable`, `opencode_collaboration_control_unsupported`, `opencode_collaboration_spawn_unsupported`, `opencode_fork_unavailable`, `opencode_image_input_unadvertised`, `opencode_operation_unavailable`, `opencode_operation_unsupported`, `opencode_permission_option_unoffered`, `opencode_plan_agent_unavailable`, `opencode_process_stdio_unavailable`, `opencode_provider_unavailable`, `opencode_question_field_unoffered`, `opencode_request_unavailable`, `opencode_settings_unavailable`, `opencode_working_directory_unavailable` |
| Bounded waits and unconfirmed work | `opencode_cleanup_deadline_exceeded`, `opencode_close_deadline_exceeded`, `opencode_collaboration_steer_unconfirmed`, `opencode_collaboration_stop_unconfirmed`, `opencode_inbox_cleanup_unconfirmed`, `opencode_instance_dispose_deadline_exceeded`, `opencode_interrupt_unconfirmed`, `opencode_process_start_timeout`, `opencode_request_answer_unconfirmed`, `opencode_request_settlement_unconfirmed`, `opencode_session_create_unconfirmed`, `opencode_setting_unconfirmed`, `opencode_steer_unconfirmed` |
| Environment reads | `opencode_environment_identity_ambiguous`, `opencode_environment_unpublishable` |
| Harness process and transport | `opencode_binary_not_found`, `opencode_event_stream_failed`, `opencode_ingress_reader_active`, `opencode_ingress_reader_detached`, `opencode_location_shutdown`, `opencode_mcp_server_failed`, `opencode_process_capacity_exhausted`, `opencode_process_exited`, `opencode_process_exited_during_startup`, `opencode_process_listening_unreported`, `opencode_process_spawn_failed`, `opencode_process_start_aborted`, `opencode_process_termination_failed`, `opencode_server_failed`, `opencode_server_start_aborted`, `opencode_server_start_failed`, `opencode_server_stop_failed`, `opencode_server_unreachable`, `opencode_transport_capacity` |
| Configuration | `opencode_configuration_not_applied`, `opencode_default_not_restored`, `opencode_model_reference_invalid`, `opencode_plan_agent_unrestorable`, `opencode_plan_mode_not_restored`, `opencode_setting_unapplied`, `opencode_setting_unreadable`, `opencode_setting_write_superseded`, `opencode_settings_not_restored`, `opencode_variant_not_offered`, `opencode_variant_not_sent` |
| Approvals and questions | `opencode_permission_resolution_invalid`, `opencode_question_answer_invalid`, `opencode_question_resolution_invalid`, `opencode_request_list_unreadable`, `opencode_request_reply_failed`, `opencode_request_retired`, `opencode_request_unreadable` |
| Sessions, turns and operations | `opencode_adapter_disposed`, `opencode_collaboration_session_mismatch`, `opencode_collaboration_steer_inactive`, `opencode_collaboration_steer_not_consumed`, `opencode_collaboration_steer_receipt_invalid`, `opencode_collaboration_stop_settled_otherwise`, `opencode_compaction_failed`, `opencode_compaction_receipt_invalid`, `opencode_execution_interrupted`, `opencode_inbox_cancel_superseded`, `opencode_inbox_cleanup_failed`, `opencode_instance_cleanup_failed`, `opencode_instance_disposed`, `opencode_interrupt_refused`, `opencode_prompt_receipt_invalid`, `opencode_provider_session_closed`, `opencode_revert_cancelled_elsewhere`, `opencode_revert_kept_elsewhere`, `opencode_revert_nothing`, `opencode_revert_nothing_staged`, `opencode_revert_refused`, `opencode_session_ancestry_unresolved`, `opencode_session_binding_mismatch`, `opencode_session_busy`, `opencode_session_closed`, `opencode_session_create_invalid`, `opencode_session_marker_refused`, `opencode_session_record_unreadable`, `opencode_steer_consumed_elsewhere`, `opencode_steer_not_consumed`, `opencode_steer_receipt_invalid`, `opencode_steer_refused`, `opencode_steer_turn_inactive`, `opencode_subagent_failed`, `opencode_turn_canceled`, `opencode_turn_prompt_invalid`, `opencode_turn_queue_closed`, `opencode_turn_queue_oversized`, `opencode_working_directory_invalid` |
| Malformed or out-of-bounds data | `opencode_ended_text_unverified`, `opencode_event_router_root_mismatch` |
| Other | `opencode_event_consumer_active`, `opencode_sign_in_routes_unread` |
| Code patterns | `opencode_toast_<variant>` uses the forwarded toast variants `warning` and `error`. `opencode_transport_<category>` and `opencode_version_probe_<failure>` use adapter categories and probe outcomes. |

### Cursor

71 codes.

| Topic | Codes |
| --- | --- |
| Late reports | `cursor_shell_delta_late` |
| Application callbacks | `cursor_application_callback_failed`, `cursor_application_output_failed` |
| Credential protection | `cursor_artifact_source_private`, `cursor_credential_discovery_timeout`, `cursor_credentials_unavailable`, `cursor_login_url_private`, `cursor_mcp_credential_url_untraced`, `cursor_optional_identifier_private`, `cursor_sdk_version_private` |
| Newer or unfamiliar harness data | `cursor_child_text_order_relaxed`, `cursor_compaction_message_ignored`, `cursor_message_kind_unknown`, `cursor_native_field_unknown`, `cursor_sdk_unknown_error`, `cursor_shell_delta_diverged`, `cursor_shell_delta_unknown`, `cursor_shell_field_unknown`, `cursor_shell_order_relaxed`, `cursor_subagent_outcome_unknown`, `cursor_tool_identity_unknown`, `cursor_tool_kind_unknown` |
| Sign-in, sign-out and account | `cursor_authentication_route_changed`, `cursor_login_aborted`, `cursor_login_state_conflict`, `cursor_login_unavailable`, `cursor_login_unknown`, `cursor_logout_account_unknown`, `cursor_logout_unavailable`, `cursor_sdk_authentication_failed` |
| Errors and warnings the harness reported | `cursor_native_notice`, `cursor_sdk_rate_limited`, `cursor_transport_retry` |
| Not offered | `cursor_checkpoint_unavailable`, `cursor_configuration_unavailable`, `cursor_model_parameter_unavailable`, `cursor_operation_unavailable`, `cursor_resume_unavailable`, `cursor_sdk_run_unsupported`, `cursor_sdk_unavailable`, `cursor_steer_unavailable`, `cursor_subagent_control_unsupported`, `cursor_subagent_unavailable`, `cursor_url_image_unsupported` |
| Bounded waits and unconfirmed work | `cursor_interrupt_unconfirmed`, `cursor_steer_unconfirmed` |
| Harness process and transport | `cursor_sdk_network_failed`, `cursor_sdk_not_installed` |
| Configuration | `cursor_configuration_initial_turn_required`, `cursor_configuration_invalid`, `cursor_model_required`, `cursor_sdk_configuration_invalid` |
| Approvals and questions | `cursor_request_unanswerable` |
| Sessions, turns and operations | `cursor_binding_invalid`, `cursor_compaction_failed`, `cursor_compaction_trimmed`, `cursor_interrupt_failed`, `cursor_open_aborted`, `cursor_operation_aborted`, `cursor_sdk_agent_busy`, `cursor_sdk_plan_required`, `cursor_session_busy`, `cursor_steer_aborted`, `cursor_steer_revert_to_followup`, `cursor_subagent_failed`, `cursor_subagent_warning_failed`, `cursor_task_identity_provisional`, `cursor_turn_not_active` |
| Malformed or out-of-bounds data | `cursor_shell_callback_unchosen` |
| Other | `cursor_sdk_agent_not_found`, `cursor_sdk_unhandled_rejection` |
| Built from provider values | `cursor_unawaited_call_<status>` uses the adapter's dispatch outcome. `cursor_subagent_<field>_credential` uses the affected display field. |

### Claude Code

115 codes.

| Topic | Codes |
| --- | --- |
| Late reports | `claude_code_abandoned_call_settled` |
| Application callbacks | `claude_code_application_callback_failed` |
| Credential protection | `claude_code_configuration_untraced`, `claude_code_credentials_unsettled`, `claude_code_identifier_refused`, `claude_code_key_forms_pending`, `claude_code_login_command_private`, `claude_code_mcp_fields_unreported`, `claude_code_mcp_status_unreported`, `claude_code_mcp_values_pending`, `claude_code_stderr_hold_exceeded` |
| Display and protocol bounds | `claude_code_request_display_altered`, `claude_code_request_display_generic`, `claude_code_text_unfitted` |
| Harness version | `claude_code_version_probe_failed` |
| Newer or unfamiliar harness data | `claude_code_additive_field`, `claude_code_configuration_mirror_diverged`, `claude_code_configuration_unknown`, `claude_code_frame_replayed`, `claude_code_operation_unknown`, `claude_code_permission_mode_unrecognized`, `claude_code_result_unrecognized`, `claude_code_terminal_reason_unrecognized`, `claude_code_tool_result_replayed`, `claude_code_unknown_message_kind`, `claude_code_unknown_message_kinds_not_itemized` |
| Sign-in, sign-out and account | `claude_code_account_quota_failed`, `claude_code_account_quota_timeout`, `claude_code_account_quota_unsupported`, `claude_code_auth_method_unrecognized`, `claude_code_auth_process_group_unconfirmed`, `claude_code_auth_status_error`, `claude_code_auth_status_failed`, `claude_code_auth_status_malformed`, `claude_code_login_attempt_reused`, `claude_code_login_attempt_unknown`, `claude_code_login_failed`, `claude_code_login_flow_unsupported`, `claude_code_login_help_probe_failed`, `claude_code_login_in_progress`, `claude_code_login_method_unsupported`, `claude_code_login_required`, `claude_code_login_route_mismatch`, `claude_code_login_sso_unverified`, `claude_code_login_status_unavailable`, `claude_code_logout_failed`, `claude_code_logout_incomplete` |
| Errors and warnings the harness reported | `claude_code_api_retry`, `claude_code_five_hour_line_reached`, `claude_code_mirror_error`, `claude_code_notification`, `claude_code_plugin_install_failed`, `claude_code_rate_limit_warning`, `claude_code_rate_limited`, `claude_code_usage_limit_retry` |
| Not offered | `claude_code_request_unavailable`, `claude_code_session_unavailable`, `claude_code_stop_unavailable` |
| Bounded waits and unconfirmed work | `claude_code_context_usage_unanswered`, `claude_code_mode_restore_ended_unconfirmed`, `claude_code_mode_restore_unconfirmed`, `claude_code_process_group_termination_unconfirmed`, `claude_code_setting_unconfirmed`, `claude_code_steering_unconfirmed`, `claude_code_stop_unconfirmed` |
| Catalog and environment reads | `claude_code_catalog_discovery_failed`, `claude_code_catalog_discovery_timeout`, `claude_code_environment_discovery_failed`, `claude_code_environment_discovery_timeout` |
| Harness process and transport | `claude_code_executable_not_found`, `claude_code_executable_unusable`, `claude_code_ingress_ceiling`, `claude_code_process_exited`, `claude_code_sdk_not_installed`, `claude_code_worker_shutting_down` |
| Configuration | `claude_code_configuration_not_applied`, `claude_code_configuration_value_invalid`, `claude_code_mode_not_restored`, `claude_code_mode_restore_refused_after_close`, `claude_code_mode_restored_after_close`, `claude_code_model_refusal_fallback`, `claude_code_model_refusal_no_fallback`, `claude_code_plan_mode_not_applied` |
| Approvals and questions | `claude_code_compaction_not_performed`, `claude_code_dialog_choice_missing`, `claude_code_elicitation_answer_invalid`, `claude_code_informational`, `claude_code_permission_denied`, `claude_code_request_unrepresentable`, `claude_code_request_withdrawn`, `claude_code_resolution_kind_mismatch` |
| Sessions, turns and operations | `claude_code_branch_anchor_invalid`, `claude_code_close_incomplete`, `claude_code_collaboration_capacity_exceeded`, `claude_code_collaboration_parent_settled`, `claude_code_compaction_failed`, `claude_code_context_usage_not_reported`, `claude_code_instance_disposed`, `claude_code_plan_capacity_exceeded`, `claude_code_session_closed`, `claude_code_session_closing`, `claude_code_session_start_failed`, `claude_code_session_writes_lost`, `claude_code_steering_not_consumed`, `claude_code_steering_unread`, `claude_code_steering_withdrawn`, `claude_code_subagent_failed`, `claude_code_turn_already_active`, `claude_code_turn_not_running`, `claude_code_turn_not_started`, `claude_code_turn_reader_reused`, `claude_code_turn_teardown_failed`, `claude_code_usage_not_reported` |
| Malformed or out-of-bounds data | `claude_code_output_invalid`, `claude_code_tool_result_later` |
| Other | `claude_code_file_not_persisted`, `claude_code_help_probe_failed`, `claude_code_option_not_offered` |
| Code patterns | `claude_code_auth_status_<result>` and `claude_code_logout_<result>` use the provider's process result. `claude_code_<error>` uses an error kind reported by Claude Code when it passes the provider's validation. |
