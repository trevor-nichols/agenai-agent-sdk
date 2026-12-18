# Upgrading to 0.5.2

**Pending candidate.** To try this patch before publication, use a [built checkout](README.md#work-from-source)
or matching local archives for every direct and transitive `@agen-ai` dependency. After publication,
upgrade all installed SDK packages together and check your lockfile. The seventeen packages keep
Agent Protocol V14 and sandbox recovery v3. No driver configuration or event schema changes are
required. For earlier upgrades, see the [Cursor changes](UPGRADING-TO-0.5.1.md) and the
[native provider migration](UPGRADING-TO-0.5.0.md).

## Handle Claude Code limits

If you route errors by code, distinguish a failed turn from a request Claude is still retrying.

| Event | Error category and code | What to do |
| --- | --- | --- |
| `turn.completed` with `outcome: 'failed'` | `rate_limited` · `claude_code_five_hour_line_reached` | Show the five-hour stop. Requested structured output is unavailable. |
| `runtime.retrying` | `rate_limited` · `claude_code_usage_limit_retry` | Keep reading the same turn. Claude owns the retry. |
| `runtime.retrying` | `transport` · `claude_code_api_retry` | Keep reading here too. This includes missing, malformed or unknown usage limits. |

The five-hour code applies when a native `success` result carries `five_hour_line_reached`,
even with `is_error: false`. Cancellation, assistant errors and explicit failure subtypes keep
their precedence. A usage retry requires a positive safe integer reset in Unix seconds and a
known or omitted limit type. The optional `delayMs` is Claude's retry delay, including zero.
The event omits the reset time and any `maxAttempts` below the reported `attempt`. Do not
resend the prompt. Separate rate-limit notices still arrive as `runtime.warning`.

## Review output protection

When `customHeadersHelper` may supply rotating request headers, readiness reports
`diagnostics.data.outputProtection.status` as `incomplete`. Look for
`claude_code_configuration_untraced` in `reasonCodes`. The first reason stays in `reasonCode`.
This code produces one content-free diagnostic per instance and one `runtime.warning` per
session on the first turn that sees it. Claude alone runs the command. The provider cannot
see future values. Declare known literals in `extraSecretValues` before opening a session
and review what you log or display. See [untraced sources](packages/provider-claude-code/README.md#untraced-sources)
for settings precedence and [masking limits](packages/provider-claude-code/README.md#documented-limitations).

The provider also masks supplied values of `CLAUDE_CODE_SESSION_IDENTITY_TOKEN`,
`CLAUDE_CODE_MARKETPLACE_LOGIN_PASSWORD`, `AWS_SECURITY_TOKEN` and `S3_SECRET_ACCESS_KEY`
at the existing eight-character threshold. This precaution does not establish which values
Claude uses to authenticate.

## Check which executable runs

The provider still requires `@anthropic-ai/claude-agent-sdk >=0.3.328` on macOS or Linux
with Node.js 22 or newer. The optional history peer remains `>=0.3.306`. An absolute
`pathToClaudeCodeExecutable` selects that file. Set it to `'bundled'` to use the SDK's binary
directly. Omit it to try the first executable `claude` on the child's `PATH`, then the bundle.

In readiness `diagnostics.data`, check `executable.source`, `executable.claudeCodeVersion`
and `sdkVersion`. The CLI's `compatibilityAdvisory` and the SDK's `sdkCompatibilityAdvisory`
are independent. Newer versions get `harness_version_newer_than_recorded` and incomparable
versions get `harness_version_unknown`. These advisories never restrict launch or self-updates.
Check readiness separately for a missing SDK or unusable executable.

## What “recorded against” means

Claude Agent SDK **0.3.351** and its bundled Claude Code **2.1.351** were the pair used for
the reviewed recordings and checks on **Linux x64 (glibc), Node.js 24.18.0**. The public
`/testing` export still loads the historical `claude-code-2.1.328` samples.

- Signed-out checks covered startup, command and local MCP tool discovery, session close
  and registry disposal across all 400 combinations of 20 SDKs and 20 executables from
  .328 through .351. Matching pairs also exercised settings and permission changes.
- Two authenticated SDK recordings on the .351 pair covered local MCP calls, approvals and
  elicitation, and an interrupt while a Bash approval was pending. The saved interrupt
  request map was reconstructed from the assistant tool call. Its original wire ID,
  description and command cannot be verified independently.
- The limit mappings used scripted inputs. The checks did not exhaust a quota or observe
  a live retry. Controlled settings, hook, MCP and credential tests cover specific inputs.
  They cannot enumerate every native credential source or encoding, or establish what
  a rotating helper actually returned.

Native branching before compaction, active goal ownership and authenticated execution from
the packaged candidate remain unverified. The recordings cover only the stated pair and platform.
