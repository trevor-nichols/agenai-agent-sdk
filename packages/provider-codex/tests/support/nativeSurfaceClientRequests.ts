// ------------------------------------------------------------------------------------------------
//                nativeSurfaceClientRequests.ts - Dispositions of Codex's account, configuration, environment and utility requests - Dependencies: nativeSurfaceEntries
// ------------------------------------------------------------------------------------------------

import { MCP_OAUTH, WINDOWS_ONLY, codexSurfaceEntries, type CodexNativeSurfaceEntry } from './nativeSurfaceEntries.js';

const { supported, notApplicable, protocolGap } = codexSurfaceEntries('client_request');

// ------------------------------------------------------------------------------------------------
//                Shared Reasons
// ------------------------------------------------------------------------------------------------

const GATEWAY = 'Explicit gateway OAuth applies only to a client that declares `explicitGatewayOauth`; the provider leaves Codex\'s default, '
  + 'in which Codex authorizes its gateway runtime itself.';
const PROVIDER_SETUP = 'Configures a cloud model provider account in Codex\'s configuration, an application-management change the provider never makes.';
const ACCOUNT_SESSIONS = 'Which signed-in account Codex uses is the user\'s choice in Codex; the instance reports the account Codex uses through `account/read`.';
const STANDALONE_COMMAND = 'Runs a standalone command for the client outside any thread; the commands Codex runs arrive as `command_execution` items.';
const HOST_PROCESS = 'Spawns an unsandboxed host process for the client, not an agent feature; the application starts its own processes.';
const CONFIG_WRITE = 'Writes the user\'s Codex configuration, which the provider never changes; settings reach Codex per thread and turn.';
const FEATURE_FLAGS = 'Codex\'s experimental feature switches are the user\'s configuration, which the provider leaves as set.';
const MIGRATION = 'Imports another agent\'s configuration and history into Codex, an application-management action the provider never performs.';
const FEEDBACK = 'Sends or saves feedback and logs for OpenAI, a Codex client action.';
const HOST_FS = 'A host filesystem helper for remote clients; the application has its own filesystem access, and Codex\'s edits arrive as `file_change` items.';
const FILE_PICKER = 'A file picker for a client\'s composer, a display helper.';
const MARKETPLACE = 'Changes Codex\'s plugin marketplaces or installed plugins, an application-management action the provider never performs.';
const BROWSE_PLUGINS = 'Browses plugins available in marketplaces; the environment reports installed plugins only.';
const SHARE_PLUGINS = 'Publishes or manages the user\'s shared plugins, an application-management action the provider never performs.';
const MCP_EVENTS = 'Subscribes the client to an MCP server\'s event stream for the client\'s own use; Codex\'s MCP calls arrive as `mcp_tool_call` items.';
const REMOTE_CONTROL = 'Pairs Codex with OpenAI\'s remote-control clients; enabling, pairing or revoking it is the user\'s Codex setting.';
const USER_VERIFICATION = 'A local device-signing primitive for OpenAI\'s own clients; the provider holds no device key.';
const REMOTE_ENVIRONMENT = 'Registers or inspects a remote execution environment for Codex; execution isolation is external to adapters (ADR-0079).';

// ------------------------------------------------------------------------------------------------
//                Dispositions
// ------------------------------------------------------------------------------------------------

export const CODEX_CLIENT_REQUEST_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  supported('initialize', 'seams', 'Opens every Codex process with the client\'s identity and capabilities; Codex\'s answer gives the version readiness reports.'),
  supported('account/read', 'authenticationRoutes', 'Reports readiness, authentication state, session-home accounts and login results from Codex\'s own account.'),
  supported('account/login/start', 'login', 'Starts Codex\'s own browser and device-code logins, and its API-key login on the API-key route.'),
  supported('account/login/cancel', 'loginCancel', 'Cancels a login the authentication port started.'),
  supported('account/logout', 'authHomes', 'Signs out through the authentication port with Codex\'s own logout.'),
  supported('account/rateLimits/read', 'accountQuotaPort', 'Reads ChatGPT account quota for the account quota port.'),
  supported('model/list', 'instanceConfiguration', 'Lists the installed Codex\'s models and efforts for the configuration catalog.'),
  supported('config/read', 'instanceConfiguration', 'Reads the user\'s effective settings for the catalog, each session\'s Codex-own values and the credential set.'),
  supported('collaborationMode/list', 'turnPlanMode', 'Finds Codex\'s plan collaboration mode for the `plan` interaction mode.'),
  supported('skills/list', 'environmentObservation', 'Reads the environment\'s skills and checks a content reference before a turn uses it.'),
  supported('skills/extraRoots/set', 'additionalSkillRoots', 'Adds the driver\'s `additionalSkillRoots` through Codex\'s own skill roots.'),
  supported('plugin/installed', 'environmentInstance', 'Lists installed plugins for the environment\'s extensions.'),
  supported('plugin/read', 'nativeSurfaceEnvironment', 'Reads each installed plugin\'s skills, hooks, apps and MCP servers for its extension components.'),
  supported('app/installed', 'environmentInstance', 'Lists installed connectors for the environment\'s integrations.'),
  supported('app/read', 'nativeSurfaceEnvironment', 'Reads the installed connectors\' names and descriptions.'),
  supported('mcpServerStatus/list', 'environmentInstance', 'Lists MCP servers with their tools and resources for the environment\'s integrations.'),
  protocolGap('account/usage/read', 'Account-wide token activity and per-thread cost estimates are not allowances: `AgentAccountQuotaSnapshot` '
    + '(agent-protocol accountQuota/types.ts) carries allowances only, and session usage already comes from `thread/tokenUsage/updated`.'),
  protocolGap('hooks/list', 'Hooks from the user\'s or project\'s configuration have no place in the environment: the Agent Protocol has hooks only '
    + 'as descriptive components of an extension (`AgentExtensionDescriptiveComponent` in agent-protocol extensions/types.ts).'),
  protocolGap('mcpServer/oauth/login', MCP_OAUTH),
  supported('permissionProfile/list', 'configurationPermissionProfiles', 'Lists Codex\'s named permission profiles for the `permission_profile` configuration field.'),
  notApplicable('account/gatewayOAuth/read', GATEWAY),
  notApplicable('account/gatewayOAuth/login', GATEWAY),
  notApplicable('account/gatewayOAuth/cancel', GATEWAY),
  notApplicable('account/rateLimitResetCredit/consume', 'Spends one of the account\'s rate-limit reset credits, a decision the provider never makes for the user.'),
  notApplicable('account/sendAddCreditsNudgeEmail', 'Asks OpenAI to email the account owner about credits, a ChatGPT client action.'),
  notApplicable('account/workspaceMessages/read', 'Messages a ChatGPT workspace administrator posts for Codex\'s own clients to display.'),
  notApplicable('account/bedrock/discover', PROVIDER_SETUP),
  notApplicable('account/bedrock/setup', PROVIDER_SETUP),
  notApplicable('account/bedrock/checkGovCloudRequirements', PROVIDER_SETUP),
  notApplicable('account/gcp/setup', PROVIDER_SETUP),
  notApplicable('accountSession/list', ACCOUNT_SESSIONS),
  notApplicable('accountSession/switch', ACCOUNT_SESSIONS),
  notApplicable('app/list', 'Lists connectors available to install; the environment reports the installed ones (`app/installed`).'),
  notApplicable('command/exec', STANDALONE_COMMAND),
  notApplicable('command/exec/write', STANDALONE_COMMAND),
  notApplicable('command/exec/terminate', STANDALONE_COMMAND),
  notApplicable('command/exec/resize', STANDALONE_COMMAND),
  notApplicable('process/spawn', HOST_PROCESS),
  notApplicable('process/writeStdin', HOST_PROCESS),
  notApplicable('process/kill', HOST_PROCESS),
  notApplicable('process/resizePty', HOST_PROCESS),
  notApplicable('config/value/write', CONFIG_WRITE),
  notApplicable('config/batchWrite', CONFIG_WRITE),
  notApplicable('skills/config/write', CONFIG_WRITE),
  notApplicable('config/mcpServer/reload', 'Reloads MCP servers after a client edits their configuration; the provider edits none.'),
  supported('configRequirements/read', 'proxyCredentials', 'Detects managed permission profiles whose credential references are absent from config/read.'),
  notApplicable('experimentalFeature/list', FEATURE_FLAGS),
  notApplicable('experimentalFeature/enablement/set', FEATURE_FLAGS),
  notApplicable('externalAgentConfig/detect', MIGRATION),
  notApplicable('externalAgentConfig/import', MIGRATION),
  notApplicable('externalAgentConfig/import/readHistories', MIGRATION),
  notApplicable('externalAgentConfig/import/recordHistory', MIGRATION),
  notApplicable('feedback/upload', FEEDBACK),
  notApplicable('feedback/save', FEEDBACK),
  notApplicable('fs/readFile', HOST_FS),
  notApplicable('fs/writeFile', HOST_FS),
  notApplicable('fs/createDirectory', HOST_FS),
  notApplicable('fs/getMetadata', HOST_FS),
  notApplicable('fs/readDirectory', HOST_FS),
  notApplicable('fs/remove', HOST_FS),
  notApplicable('fs/copy', HOST_FS),
  notApplicable('fs/watch', HOST_FS),
  notApplicable('fs/unwatch', HOST_FS),
  notApplicable('fuzzyFileSearch', FILE_PICKER),
  notApplicable('getAuthStatus', 'A legacy request Codex accepts outside its generated schema; `account/read`, which the provider uses, reports the same sign-in state.'),
  notApplicable('getConversationSummary', 'A legacy request Codex accepts outside its generated schema that summarizes a stored conversation, which belongs to the user; the provider reads its own thread with `thread/read`.'),
  notApplicable('gitDiffToRemote', 'A legacy request Codex accepts outside its generated schema that diffs a working tree against its remote for a client\'s own view; the provider publishes Codex\'s own diffs.'),
  notApplicable('fuzzyFileSearch/sessionStart', FILE_PICKER),
  notApplicable('fuzzyFileSearch/sessionUpdate', FILE_PICKER),
  notApplicable('fuzzyFileSearch/sessionStop', FILE_PICKER),
  notApplicable('marketplace/add', MARKETPLACE),
  notApplicable('marketplace/remove', MARKETPLACE),
  notApplicable('marketplace/upgrade', MARKETPLACE),
  notApplicable('plugin/install', `${MARKETPLACE.slice(0, -1)} (the client defines \`installPlugin\`, but no path calls it).`),
  notApplicable('plugin/uninstall', `${MARKETPLACE.slice(0, -1)} (the client defines \`uninstallPlugin\`, but no path calls it).`),
  notApplicable('plugin/reconcile', MARKETPLACE),
  notApplicable('plugin/list', BROWSE_PLUGINS),
  notApplicable('plugin/search', BROWSE_PLUGINS),
  notApplicable('plugin/skill/read', BROWSE_PLUGINS),
  notApplicable('plugin/share/save', SHARE_PLUGINS),
  notApplicable('plugin/share/updateTargets', SHARE_PLUGINS),
  notApplicable('plugin/share/list', SHARE_PLUGINS),
  notApplicable('plugin/share/checkout', SHARE_PLUGINS),
  notApplicable('plugin/share/delete', SHARE_PLUGINS),
  notApplicable('mcpServer/resource/read', 'Reads an MCP resource for the client; Codex reads resources through its own MCP tools.'),
  notApplicable('mcpServer/tool/call', 'Calls an MCP tool for the client; Codex\'s own MCP calls arrive as `mcp_tool_call` items.'),
  notApplicable('mcpServer/event/stream/start', MCP_EVENTS),
  notApplicable('mcpServer/event/stream/stop', MCP_EVENTS),
  notApplicable('memory/status', 'A client view of Codex\'s memory store; Codex uses its memories itself.'),
  notApplicable('memory/reset', 'Erases the user\'s Codex memories, which the provider never does.'),
  notApplicable('mock/experimentalMethod', 'A test-only method Codex uses to check its experimental gating.'),
  notApplicable('modelProvider/list', 'Lists the model providers the user\'s configuration defines and its default, for a client\'s provider '
    + 'picker; which provider Codex uses is the user\'s configuration, and the instance lists its models with `model/list`.'),
  notApplicable('modelProvider/config/write', PROVIDER_SETUP),
  notApplicable('modelProvider/default/set', CONFIG_WRITE),
  notApplicable('account/securitySetup/read', 'An optional account security reminder (a title, a description and a link) for OpenAI\'s own clients '
    + 'to show; reading it changes nothing, and the instance reports the account Codex uses through `account/read`.'),
  notApplicable('modelProvider/capabilities/read', 'Says whether the model provider offers image generation and web search; Codex decides which tools '
    + 'to offer, and the provider publishes whatever Codex runs.'),
  notApplicable('remoteControl/enable', REMOTE_CONTROL),
  notApplicable('remoteControl/disable', REMOTE_CONTROL),
  notApplicable('remoteControl/status/read', REMOTE_CONTROL),
  notApplicable('remoteControl/pairing/start', REMOTE_CONTROL),
  notApplicable('remoteControl/pairing/status', REMOTE_CONTROL),
  notApplicable('remoteControl/client/list', REMOTE_CONTROL),
  notApplicable('remoteControl/client/revoke', REMOTE_CONTROL),
  notApplicable('rollout/compress', 'Background maintenance of Codex\'s stored rollouts.'),
  notApplicable('server/diagnostics', 'Content-free diagnostics of the app-server for its own clients; the provider reports its own process failures (D34).'),
  notApplicable('userVerification/status', USER_VERIFICATION),
  notApplicable('userVerification/enroll', USER_VERIFICATION),
  notApplicable('userVerification/delete', USER_VERIFICATION),
  notApplicable('userVerification/verify', USER_VERIFICATION),
  notApplicable('userVerification/cancel', USER_VERIFICATION),
  notApplicable('windowsSandbox/readiness', WINDOWS_ONLY),
  notApplicable('windowsSandbox/setupStart', WINDOWS_ONLY),
  notApplicable('environment/add', REMOTE_ENVIRONMENT),
  notApplicable('environment/info', REMOTE_ENVIRONMENT),
  notApplicable('environment/status', REMOTE_ENVIRONMENT),
];
