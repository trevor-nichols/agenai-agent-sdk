// ------------------------------------------------------------------------------------------------
//                nativeSurfaceServerMessages.ts - Dispositions of Codex's server requests, notifications and client capabilities - Dependencies: nativeSurfaceEntries
// ------------------------------------------------------------------------------------------------

import {
  MCP_OAUTH,
  NO_AUDIO,
  THREAD_STORE,
  WINDOWS_ONLY,
  codexSurfaceEntries,
  type CodexNativeSurfaceEntry,
} from './nativeSurfaceEntries.js';

const request = codexSurfaceEntries('server_request');
const note = codexSurfaceEntries('server_notification');
const capability = codexSurfaceEntries('client_capability');

// ------------------------------------------------------------------------------------------------
//                Server Requests
// ------------------------------------------------------------------------------------------------

const LEGACY_APPROVAL = 'Codex sends it only for turns started through its deprecated `SendUserTurn`/`SendUserMessage` APIs, which the provider '
  + 'never uses; a stray one gets Codex\'s `abort`.';

export const CODEX_SERVER_REQUEST_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  request.supported('item/commandExecution/requestApproval', 'requestShapeDecisions', 'Opens a command approval with every decision Codex lists, in Codex\'s order.'),
  request.supported('item/fileChange/requestApproval', 'requestShapeDecisions', 'Opens a file-change approval with the `accept`, `acceptForSession` '
    + 'and `cancel` answers Codex\'s own client offers, as Codex lists none.'),
  request.supported('item/permissions/requestApproval', 'requestShapeDecisions', 'Opens a permissions approval with the grants Codex\'s own client '
    + 'offers: `turn`, `turn` with `strictAutoReview`, `session`, and none.', 'Codex keeps a `turn` or `strictAutoReview` grant for the rest of the '
    + 'turn, and `AGENT_APPROVAL_PERSISTENCES` (agent-protocol requests/types.ts) has only `once`, `session` and `workspace`, so those grants are '
    + 'provider-managed remembrance whose explanation says so.'),
  request.supported('item/tool/requestUserInput', 'requestShapeQuestions', 'Opens Codex\'s questions as a structured elicitation answered in Codex\'s '
    + 'reply shape.', 'An elicitation carries at most 16 fields and 100 choices a field (agent-protocol requests/types.ts), so questions beyond '
    + 'them are not asked and Codex gets its own empty answer for each (`codex_request_choices_limited`).'),
  request.supported('mcpServer/elicitation/request', 'requestShapeQuestions', 'Opens an MCP elicitation (a form or a URL) as a structured '
    + 'elicitation.', 'Elicitation fields carry no number kind, default, string `format`, `minLength`, `minimum`, `maximum` or `minItems`, and at '
    + 'most 16 fields and 100 choices (agent-protocol requests/types.ts), so a number is a text field the provider parses, those bounds are checked '
    + 'before any reply is written, defaults are not shown, and properties or choices beyond the limits get no value (`codex_request_choices_limited`).'),
  request.supported('currentTime/read', 'nativeRequestRouting', 'Answers Codex\'s clock read with the session clock, during a turn or a compaction, '
    + 'for each release that still asks it.'),
  request.protocolGap('item/tool/call', 'Codex calls dynamic tools a client registered on the thread, and `AgentRequest` (agent-protocol '
    + 'requests/types.ts) is only an approval or an elicitation, so the provider registers none and answers a call from a thread another client '
    + 'created with a failed tool result (`codex_dynamic_tool_unavailable`).', 'nativeRequestRouting'),
  request.notApplicable('account/chatgptAuthTokens/refresh', 'Codex asks it only of a client that signed in with external `chatgptAuthTokens`; '
    + 'Codex owns its login, and an unsolicited request gets method-not-found.', 'nativeRequestRouting'),
  request.notApplicable('attestation/generate', 'Codex asks it only of a client that declared `requestAttestation`; the provider has no attestation, '
    + 'and an unsolicited request gets method-not-found.', 'nativeRequestRouting'),
  request.notApplicable('execCommandApproval', LEGACY_APPROVAL, 'nativeRequestRouting'),
  request.notApplicable('applyPatchApproval', LEGACY_APPROVAL, 'nativeRequestRouting'),
];

// ------------------------------------------------------------------------------------------------
//                Server Notifications
// ------------------------------------------------------------------------------------------------

const ORGANIZATION = 'Follows changes to Codex\'s own thread list organization (sections, projects), which the provider never makes.';
const GOAL = 'A thread goal Codex pursues across turns has no Agent Protocol type or event (`AGENT_EVENT_TYPES` in agent-protocol events/types.ts).';
const REALTIME = `A realtime voice session, which the provider cannot start: ${NO_AUDIO}.`;
const AUTO_REVIEW = 'A verdict of Codex\'s automatic approval reviewer has no Agent Protocol type: requests are decisions the application makes '
  + 'and `review` items are code reviews; Codex marks the payload unstable.';
const NOT_STARTED = (method: string) => `Follows \`${method}\`, which the provider never sends.`;
const AUTH_RECOVERY = 'Published as a `runtime.warning` with Codex\'s message about signing in to its model provider again.';

export const CODEX_SERVER_NOTIFICATION_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  note.supported('turn/started', 'adapterTurns', 'Publishes `turn.started`.'),
  note.supported('turn/completed', 'adapterTurns', 'Publishes `turn.completed` with Codex\'s outcome; an unknown status is a failure, never success.'),
  note.supported('turn/plan/updated', 'nativeSurfaceTurn', 'Publishes Codex\'s root plan as `turn.plan.updated` and a child\'s plan as an attributed item.'),
  note.supported('turn/diff/updated', 'nativeSurfaceTurn', 'Publishes the root diff summary as `turn.diff.updated` and a child\'s exact aggregate as an attributed artifact.'),
  note.supported('item/started', 'adapterRequests', 'Opens each Codex item as its Agent Protocol item kind, unknown items as `unknown`.'),
  note.supported('item/completed', 'adapterRequests', 'Completes each Codex item with its status; a status the provider does not know leaves '
    + 'the item open until later evidence or the turn\'s end settles it.'),
  note.supported('item/agentMessage/delta', 'adapterTurns', 'Streams assistant text as `content.delta` (`assistant_text`).'),
  note.supported('item/plan/delta', 'nativeSurfaceTurn', 'Streams plan text as `content.delta` (`plan_text`).'),
  note.supported('item/reasoning/summaryTextDelta', 'nativeSurfaceTurn', 'Streams reasoning summaries as `content.delta` (`reasoning_summary`).'),
  note.supported('item/reasoning/textDelta', 'nativeSurfaceTurn', 'Streams raw reasoning as `content.delta` (`reasoning_text`).'),
  note.supported('item/commandExecution/outputDelta', 'displayCredentials', 'Streams command output as `content.delta` (`command_output`).'),
  note.supported('item/fileChange/patchUpdated', 'nativeSurfaceTurn', 'Publishes the live file changes and exact diffs as Codex reports them. Repeated copies do not repeat the text.'),
  note.supported('item/fileChange/outputDelta', 'nativeSurfaceTurn', 'Streams an older Codex\'s patch output as `file_change_output`; codex-cli 0.167.2 no longer sends it.'),
  note.supported('item/mcpToolCall/progress', 'nativeSurfaceTurn', 'Publishes MCP tool progress as `progress.updated` (`tool`).'),
  note.supported('hook/started', 'nativeSurfaceTurn', 'Publishes a hook run\'s start as `progress.updated` (`hook`, `started`).'),
  note.supported('hook/completed', 'nativeSurfaceTurn', 'Publishes a hook run\'s end as `progress.updated` (`hook`, `completed`).'),
  note.supported('serverRequest/resolved', 'requestDelivery', 'Retires a request Codex resolved or withdrew, so a late answer is refused before anything is written.'),
  note.supported('thread/tokenUsage/updated', 'tokenUsageContext', 'Publishes the session tree\'s cumulative usage and the thread\'s context usage.'),
  note.supported('thread/started', 'tokenUsageDescendants', 'Tracks the subagent threads whose usage the session totals and whose items the '
    + 'parent turn publishes as theirs.'),
  note.supported('thread/settings/updated', 'turnPlanMode', 'Observes the collaboration mode Codex applied to the session\'s thread for plan mode.'),
  note.supported('error', 'failureLifecycle', 'Publishes Codex\'s errors as `runtime.error`, or `runtime.retrying` while Codex retries; '
    + 'a subagent\'s errors are `runtime.warning`.'),
  note.supported('warning', 'turnCompaction', 'Publishes Codex\'s warnings, thread-less ones included, as `runtime.warning`.'),
  note.supported('configWarning', 'mapperConfigurationWarning', 'Publishes Codex\'s configuration warning, summary and details, as `runtime.warning`.'),
  note.supported('model/rerouted', 'mapperWarningInventory', 'Publishes a model reroute as a `runtime.warning` with Codex\'s own client\'s line and Codex\'s reason.'),
  note.supported('account/login/completed', 'adapterSessions', 'Settles a login attempt and confirms Codex accepted an API key.'),
  note.supported('account/rateLimits/updated', 'accountQuotaPort', 'Merges Codex\'s rolling quota updates into the instance\'s account quota.'),
  note.supported('skills/changed', 'environmentObservation', 'Invalidates the environment\'s content and extensions.'),
  note.supported('app/list/updated', 'nativeSurfaceEnvironment', 'Invalidates the environment\'s integrations.'),
  note.supported('deprecationNotice', 'mapperUserWarnings', 'Published as a `runtime.warning` with Codex\'s summary and details.'),
  note.supported('guardianWarning', 'mapperUserWarnings', 'Published as a `runtime.warning` with Codex\'s message.'),
  note.supported('mcpServer/startupStatus/updated', 'mapperWarningInventory', 'Invalidates the environment\'s integrations, and publishes a '
    + 'server that failed or stopped starting as a `runtime.warning`.'),
  note.protocolGap('mcpServer/oauthLogin/completed', MCP_OAUTH),
  note.supported('modelProvider/authRecoveryStarted', 'mapperUserWarnings', AUTH_RECOVERY),
  note.supported('modelProvider/authRecoveryCompleted', 'mapperUserWarnings', AUTH_RECOVERY),
  note.protocolGap('thread/name/updated', 'A thread title Codex generates has no Agent Protocol place: sessions carry no title '
    + '(`AgentProviderSession` in agent-runtime sessions.ts) and no event reports one.'),
  note.protocolGap('thread/goal/updated', GOAL),
  note.protocolGap('thread/goal/cleared', GOAL),
  note.protocolGap('item/autoApprovalReview/started', AUTO_REVIEW),
  note.protocolGap('item/autoApprovalReview/completed', AUTO_REVIEW),
  note.protocolGap('autoApprovalReview/strictReviewRequired', AUTO_REVIEW),
  note.protocolGap('item/commandExecution/terminalInteraction', 'Input Codex writes to a running command\'s terminal has no place on a command '
    + 'item: `AGENT_CONTENT_STREAM_KINDS` (agent-protocol turns/types.ts) has `command_output` only.'),
  ...['thread/realtime/started', 'thread/realtime/itemAdded', 'thread/realtime/item/started', 'thread/realtime/item/transcript/delta',
    'thread/realtime/item/completed', 'thread/realtime/transcript/delta', 'thread/realtime/transcript/done', 'thread/realtime/outputAudio/delta',
    'thread/realtime/sdp', 'thread/realtime/closed'].map((name) => note.protocolGap(name, REALTIME)),
  note.supported('thread/status/changed', 'mapperWarningInventory', 'Publishes a thread\'s system error as a `runtime.warning`; its other '
    + 'states (idle, active, waiting on approval) repeat what the turn\'s events and open requests publish.'),
  note.notApplicable('thread/closed', 'Codex unloads a thread when its last subscriber leaves; each session\'s process serves one thread and ends with the session.'),
  note.notApplicable('thread/compacted', 'Deprecated: Codex reports compaction as `contextCompaction` items, which the provider maps.'),
  note.notApplicable('item/reasoning/summaryPartAdded', 'Marks where a reasoning summary part begins; its text arrives in `summaryTextDelta`.'),
  note.notApplicable('account/updated', 'The instance reads the account with `account/read` whenever readiness, authentication state, quota or a session needs it.'),
  note.notApplicable('account/gatewayOAuth/changed', 'Reports explicit gateway OAuth, which applies only to a client that declares `explicitGatewayOauth`.'),
  note.notApplicable('thread/archived', THREAD_STORE),
  note.notApplicable('thread/unarchived', THREAD_STORE),
  note.notApplicable('thread/deleted', THREAD_STORE),
  note.notApplicable('thread/reverted', NOT_STARTED('thread/revert')),
  note.notApplicable('thread/readState/changed', 'Read and unread marks for Codex\'s thread list, a client display state.'),
  note.notApplicable('thread/section/changed', ORGANIZATION),
  note.notApplicable('project/changed', ORGANIZATION),
  note.notApplicable('thread/project/updated', ORGANIZATION),
  note.notApplicable('thread/attachment/updated', 'Follows records a client attaches to a thread; the provider attaches none.'),
  note.notApplicable('thread/prediction/updated', 'Codex\'s prediction of the user\'s next prompt, for a client\'s composer.'),
  note.notApplicable('thread/queue/changed', NOT_STARTED('thread/queue/add')),
  note.notApplicable('thread/environment/connected', 'Follows remote execution environments; execution isolation is external to adapters (ADR-0079).'),
  note.supported('thread/environment/disconnected', 'mapperWarningInventory', 'Publishes a lost environment connection as a `runtime.warning`.'),
  note.supported('remoteControl/status/changed', 'roundEightParity', 'Publishes an errored native remote-control connection as a warning.'),
  note.supported('thread/realtime/error', 'roundEightParity', 'Publishes Codex\'s realtime error as a warning when observed.'),
  note.notApplicable('command/exec/outputDelta', NOT_STARTED('command/exec')),
  note.notApplicable('process/outputDelta', NOT_STARTED('process/spawn')),
  note.notApplicable('process/exited', NOT_STARTED('process/spawn')),
  note.notApplicable('mcpServer/event/stream/notification', NOT_STARTED('mcpServer/event/stream/start')),
  note.notApplicable('externalAgentConfig/import/progress', NOT_STARTED('externalAgentConfig/import')),
  note.notApplicable('externalAgentConfig/import/completed', NOT_STARTED('externalAgentConfig/import')),
  note.notApplicable('fs/changed', NOT_STARTED('fs/watch')),
  note.notApplicable('fuzzyFileSearch/sessionUpdated', NOT_STARTED('fuzzyFileSearch/sessionStart')),
  note.notApplicable('fuzzyFileSearch/sessionCompleted', NOT_STARTED('fuzzyFileSearch/sessionStart')),
  note.notApplicable('thread/search/partial', NOT_STARTED('thread/search/stream')),
  note.supported('model/safetyBuffering/updated', 'roundEightParity', 'Publishes a runtime warning when Codex requests a safety buffering indicator.'),
  note.notApplicable('model/verification', 'Lists account verifications that apply to the turn (`trustedAccessForCyber`); they change nothing the turn publishes.'),
  note.notApplicable('turn/moderationMetadata', 'Moderation metadata for OpenAI\'s own clients; it changes nothing the turn publishes.'),
  note.notApplicable('windows/worldWritableWarning', WINDOWS_ONLY),
  note.notApplicable('windowsSandbox/setupCompleted', WINDOWS_ONLY),
];

// ------------------------------------------------------------------------------------------------
//                Client Notification And Capabilities
// ------------------------------------------------------------------------------------------------

export const CODEX_CLIENT_NOTIFICATION_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  codexSurfaceEntries('client_notification').supported('initialized', 'environmentInstance', 'Follows Codex\'s `initialize` answer on every process.'),
];

export const CODEX_CLIENT_CAPABILITY_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  capability.supported('experimentalApi', 'requestShapeHumanCommand', 'Advertised on every process, so Codex offers its experimental methods '
    + 'and fields (plan mode and `currentTime/read` among them).'),
  capability.supported('requiredHumanApproval', 'requestShapeHumanCommand', 'Advertised on every process, so Codex presents its managed '
    + '`humanCommand` checkpoints, which the provider opens as command approvals.'),
  capability.notApplicable('explicitGatewayOauth', 'Left out, Codex authorizes its gateway runtime itself, its default; declaring it would make Codex '
    + 'wait for an `account/gatewayOAuth/login` the provider never sends.'),
  capability.protocolGap('extensions', 'Declaring `openai/form` would let MCP servers send OpenAI\'s free-form elicitation schema, which '
    + '`AGENT_ELICITATION_FIELD_KINDS` (agent-protocol requests/types.ts) cannot represent; left out, servers use the standard `form` the provider shows.'),
  capability.protocolGap('mcpServerOpenaiFormElicitation', 'The legacy switch for `openai/form` MCP elicitations; the reason under `extensions` applies.'),
  capability.notApplicable('optOutNotificationMethods', 'Opting out would hide Codex notifications; the provider receives every notification Codex sends.'),
  capability.notApplicable('requestAttestation', 'Opts into `attestation/generate`, which attests an OpenAI client application; the provider has none, '
    + 'and left out Codex sends no attestation, its default.'),
];
