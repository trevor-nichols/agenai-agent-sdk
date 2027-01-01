# Codex 0.180.0 read-only sample

Captured on macOS arm64 on 31 December 2026 using the installed `codex app-server`
with a fresh temporary `HOME` and `CODEX_HOME`, no credentials and experimental
protocol methods enabled. No thread was opened. No user input was submitted.

`reads.json` contains projections of native replies. The first two visible model
rows come from `model/list` with `includeHidden: false` and `modelProvider: "openai"`.
The sample retains effort and tier IDs and defaults, excluding descriptions and
unrelated fields. Profile and collaboration lists retain only control fields.
The configuration sample records the inspected defaults and the ordered layer
types and key names. The original layer files, versions and paths are absent.
Configuration and permission reads used the same temporary directory.

The synthetic peer tests supply their own account, policy, permissions, tiers
and turn events. They do not establish authenticated eligibility or use. This
sample is separate from the full release recordings.

## Separate workspace opening experiment

On the same platform and CLI, start a new process in each canonical temporary
workspace with a new disposable home and no credentials. Initialize with experimental
methods enabled. Read `config/read` with layers for that directory, open one thread,
read the same configuration again, unsubscribe and dispose. Never send a turn.
Compare the loaded layers, origins, effective values and home configuration file
change time. Do not run the explicit-directory comparison in a shared home.

Both private home layouts used file storage for MCP OAuth, disabled history persistence,
memories and bundled skills. The login layout used file credential storage. The key layout
used ephemeral storage, the driver's two standard CLI overrides for ephemeral storage and
the OpenAI API URL, and `historyMode: "legacy"`. The opening used `gpt-6.3-astra`,
`sandbox: "workspace-write"`, `approvalPolicy: "on-request"` and `approvalsReviewer: "user"`.

| Opening in each layout | Observed result |
| --- | --- |
| Process directory only, fresh directory and fresh Git repository | Both cwd fields and the sole runtime root matched. No config or source change. |
| Process directory only, exact trust | Same boundary and unchanged configuration. |
| Process directory only, untrusted project or an unrelated trust record with a project file | The project layer stayed disabled. The controlled fresh path excludes these configurations. |
| Explicit `thread/start.cwd` as well, fresh Git repository | The home configuration and the native read both changed. |

All replies reported `workspaceWrite` with no extra roots, networking off, both
temporary-directory exclusions false, and null opening effort and active profile.
Only the key layout added the session flags layer. The [native branch](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/thread_processor.rs#L1654-L1729)
explains the difference. This experiment tests source stability at opening. The
authenticated paths and turn behavior use synthetic peers in `controlledWorkspace.test.ts`.
