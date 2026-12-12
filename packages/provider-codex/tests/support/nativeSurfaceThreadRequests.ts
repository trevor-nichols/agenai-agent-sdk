// ------------------------------------------------------------------------------------------------
//                nativeSurfaceThreadRequests.ts - Dispositions of Codex's thread, turn, review and project requests - Dependencies: nativeSurfaceEntries
// ------------------------------------------------------------------------------------------------

import {
  NO_AUDIO,
  SESSION_OPERATION_LIMIT,
  THREAD_STORE,
  codexSurfaceEntries,
  type CodexNativeSurfaceEntry,
} from './nativeSurfaceEntries.js';

const { supported, notApplicable, protocolGap } = codexSurfaceEntries('client_request');

// ------------------------------------------------------------------------------------------------
//                Shared Reasons
// ------------------------------------------------------------------------------------------------

const AUDIO_INPUT = 'Codex\'s `audio` and `localAudio` inputs have no Agent Protocol part (`AgentTurnInputPart` in agent-protocol turns/types.ts).';
const HISTORY = 'Pages Codex\'s stored history; the application keeps each session\'s events, and the provider reads history only with '
  + '`thread/read` to check a branch.';
const SEARCH = 'Lists or searches Codex\'s stored threads, which belong to the user; the application owns its sessions and resumes from the binding it kept.';
const ORGANIZATION = 'Organizes threads in Codex\'s own thread list (sections, projects); the application organizes its own sessions.';
const ATTACHMENTS = 'Records a client attaches to a thread in Codex\'s store; the provider attaches none.';
const QUEUE = 'A client\'s queue of messages Codex stores and sends after the active turn; the application starts each turn itself.';
const GOAL = 'A thread goal Codex pursues across turns (objective, status, token budget) has no Agent Protocol type or session port '
  + '(`AgentProviderSession` in agent-runtime sessions.ts); collaboration objectives describe subagents only.';
const BACKGROUND_TERMINALS = `Listing and stopping the background terminals Codex started needs a session process inventory the Agent Protocol lacks, and ${SESSION_OPERATION_LIMIT}.`;
const REALTIME = `A realtime voice session: ${NO_AUDIO}.`;
const SAMPLE = 'A side answer drawn from the thread\'s context that never enters its history has no Agent Protocol counterpart; every run is a turn of the session.';
const ELICITATION_COUNTER = 'For helpers that hold an approval outside the app-server request flow; every prompt the provider carries is an '
  + 'app-server request whose wait Codex already tracks.';

// ------------------------------------------------------------------------------------------------
//                Dispositions
// ------------------------------------------------------------------------------------------------

export const CODEX_THREAD_REQUEST_DISPOSITIONS: readonly CodexNativeSurfaceEntry[] = [
  supported('thread/start', 'adapterSessions', 'Opens each session\'s Codex thread in the session\'s working directory with the settings it chose.'),
  supported('thread/resume', 'adapterBranching', 'Resumes the Codex thread a session binding names; a Codex without it makes resumption unsupported.'),
  supported('thread/fork', 'adapterBranching', 'Branches a session with Codex\'s own fork through the chosen turn, inclusive, into a new ordinary thread (never attached to its source); later turns are omitted and the source thread is left as it was.'),
  supported('thread/read', 'adapterBranching', 'Checks a fork\'s history against the branch\'s anchor turn before the branch opens.'),
  supported('thread/compact/start', 'interactionControlCompaction', 'Runs the `compact-context` session operation: Codex replaces the thread\'s history with a summary and the earlier user messages, as a compaction checkpoint.'),
  supported('turn/start', 'adapterTurns', 'Starts each run with its text, images, content references, settings, plan mode and output schema.', AUDIO_INPUT),
  supported('turn/steer', 'turnSteerReferences', 'Steers the active turn with text, images and content references.', AUDIO_INPUT),
  supported('turn/interrupt', 'adapterTurns', 'Interrupts the active turn for the interruption port, a canceled run and turn teardown.'),
  protocolGap('review/start', 'A Codex review is a full turn that can raise approvals; `AGENT_TURN_INTERACTION_MODES` (agent-protocol '
    + `turns/types.ts) has only \`default\` and \`plan\`, and ${SESSION_OPERATION_LIMIT}.`),
  protocolGap('turn/settings/update', 'Codex changes the running turn\'s model, effort and reviewer and never later turns (`TurnSettingsUpdateParams`); '
    + 'an Agent Protocol configuration selection belongs to the session (`AgentSessionConfigurationControl` in agent-runtime sessions.ts) and has no turn scope.'),
  supported('thread/settings/update', 'settingsRestore', 'Returns the thread\'s moved settings before its Codex closes, for a session\'s close or a configuration change, and returns a thread from plan mode when a plan turn ends; each turn\'s own settings travel with `turn/start`.'),
  protocolGap('thread/goal/set', GOAL),
  protocolGap('thread/goal/get', GOAL),
  protocolGap('thread/goal/clear', GOAL),
  protocolGap('thread/shellCommand', `A shell command the user runs inside the thread (Codex's \`!\` command) has no turn input part, and ${SESSION_OPERATION_LIMIT}.`),
  protocolGap('thread/backgroundTerminals/list', BACKGROUND_TERMINALS),
  protocolGap('thread/backgroundTerminals/terminate', BACKGROUND_TERMINALS),
  protocolGap('thread/backgroundTerminals/clean', BACKGROUND_TERMINALS),
  protocolGap('thread/approveGuardianDeniedAction', 'Approving an action Codex\'s automatic reviewer already denied is a decision after the '
    + `fact; requests carry only decisions Codex is waiting for, and ${SESSION_OPERATION_LIMIT}.`),
  protocolGap('thread/sample', SAMPLE),
  protocolGap('thread/sample/cancel', `Cancels a \`thread/sample\`. ${SAMPLE}`),
  protocolGap('thread/realtime/start', REALTIME),
  protocolGap('thread/realtime/stop', REALTIME),
  protocolGap('thread/realtime/appendAudio', REALTIME),
  protocolGap('thread/realtime/appendSpeech', REALTIME),
  protocolGap('thread/realtime/appendText', REALTIME),
  protocolGap('thread/realtime/listVoices', REALTIME),
  protocolGap('thread/realtime/list', `Lists a realtime voice session's recorded events. ${REALTIME}`),
  notApplicable('thread/archive', THREAD_STORE),
  notApplicable('thread/unarchive', THREAD_STORE),
  notApplicable('thread/delete', THREAD_STORE),
  notApplicable('thread/name/set', 'Names a thread in Codex\'s thread list; the application names its own sessions.'),
  notApplicable('thread/metadata/update', 'Client metadata (project, Git details) for Codex\'s thread list; the provider sets none.'),
  notApplicable('thread/readState/update', 'Read and unread marks for Codex\'s thread list, a client display state.'),
  notApplicable('thread/list', SEARCH),
  notApplicable('thread/loaded/list', SEARCH),
  notApplicable('thread/search', SEARCH),
  notApplicable('thread/searchOccurrences', SEARCH),
  notApplicable('thread/search/stream', SEARCH),
  notApplicable('thread/search/cancel', `Cancels a \`thread/search\`. ${SEARCH}`),
  notApplicable('thread/search/stream/cancel', `Cancels a \`thread/search/stream\`. ${SEARCH}`),
  notApplicable('thread/prepareApprovedPlan', 'Prepares an approved plan as the first turn of a fresh thread, the handoff behind the TUI\'s '
    + '"clear context and implement"; plan approval completes without it, as in Codex\'s default "implement this plan", which continues '
    + 'the same thread out of plan mode, as the provider\'s plan return does.'),
  notApplicable('thread/items/list', HISTORY),
  notApplicable('thread/items/read', HISTORY),
  notApplicable('thread/turns/list', HISTORY),
  notApplicable('thread/timeline/list', HISTORY),
  notApplicable('thread/revert', 'Replaces a paginated thread\'s stored history with the prefix before a turn, dropping that turn and every later one, and reverts no local file change; the provider branches through a turn with '
    + '`thread/fork` instead, which leaves the source thread as it was.'),
  notApplicable('thread/attachment/add', ATTACHMENTS),
  notApplicable('thread/attachment/list', ATTACHMENTS),
  notApplicable('thread/attachment/remove', ATTACHMENTS),
  notApplicable('thread/attachmentOwner/list', ATTACHMENTS),
  notApplicable('thread/section/move', ORGANIZATION),
  notApplicable('threadSection/list', ORGANIZATION),
  notApplicable('threadSection/create', ORGANIZATION),
  notApplicable('threadSection/update', ORGANIZATION),
  notApplicable('threadSection/delete', ORGANIZATION),
  notApplicable('project/list', ORGANIZATION),
  notApplicable('project/read', ORGANIZATION),
  notApplicable('project/create', ORGANIZATION),
  notApplicable('project/import', ORGANIZATION),
  notApplicable('project/update', ORGANIZATION),
  notApplicable('project/move', ORGANIZATION),
  notApplicable('project/delete', ORGANIZATION),
  notApplicable('thread/queue/add', QUEUE),
  notApplicable('thread/queue/list', QUEUE),
  notApplicable('thread/queue/update', QUEUE),
  notApplicable('thread/queue/delete', QUEUE),
  notApplicable('thread/queue/reorder', QUEUE),
  notApplicable('thread/queue/start', QUEUE),
  notApplicable('thread/unsubscribe', 'Each session\'s Codex process serves that session\'s thread, and closing the session ends the process.'),
  notApplicable('thread/inject_items', 'Appends raw model items to a thread without a turn; the provider adds input only as turns and steering.'),
  notApplicable('thread/guardianReview', 'Reviews a command a client injected with `thread/inject_items`; the provider injects nothing.'),
  notApplicable('thread/increment_elicitation', ELICITATION_COUNTER),
  notApplicable('thread/decrement_elicitation', ELICITATION_COUNTER),
  notApplicable('thread/memory/read', 'A client view of Codex\'s memories for the thread; Codex uses its memories itself.'),
  notApplicable('thread/memoryMode/set', 'Codex keeps the memory mode the user configured; a per-thread override is the user\'s choice in Codex.'),
  notApplicable('thread/prediction/request', 'Asks Codex to predict the user\'s next prompt for a client\'s composer, a display helper.'),
];
