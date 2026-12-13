// ------------------------------------------------------------------------------------------------
//                nativeSurfaceGapQuestions.ts - The Agent Protocol questions Codex's native surface raises for MS012 Workstream F - Dependencies: nativeSurfaceEntries
// ------------------------------------------------------------------------------------------------

import type { CodexNativeSurfaceEntry } from './nativeSurfaceEntries.js';

export interface CodexProtocolGapQuestion {
  readonly question: string;
  /** The `protocol_gap` entries, and supported entries with a partial `gap`, the question answers for. */
  readonly covers: (entry: CodexNativeSurfaceEntry) => boolean;
}

/** True for an entry the protocol cannot fully carry: a `protocol_gap`, or a supported element with a partial `gap`. */
export const codexProtocolGapEntry = (entry: CodexNativeSurfaceEntry): boolean => entry.status === 'protocol_gap' || entry.gap !== undefined;

const named = (...names: readonly string[]) => (entry: CodexNativeSurfaceEntry) => names.includes(entry.name);
const prefixed = (prefix: string) => (entry: CodexNativeSurfaceEntry) => entry.name.startsWith(prefix);

export const CODEX_PROTOCOL_GAP_QUESTIONS: readonly CodexProtocolGapQuestion[] = [
  { question: 'Should turns gain a review interaction mode, or session operations be allowed to open requests and publish ordinary items, '
    + 'so that a harness review, a full turn that can raise approvals, can run?', covers: named('review/start') },
  { question: 'Should an integration be able to sign in through the harness (an MCP server\'s OAuth login, with its authorization URL and '
    + 'completion), as the provider\'s own login does?', covers: named('mcpServer/oauth/login', 'mcpServer/oauthLogin/completed') },
  { question: 'Should a configuration selection be able to apply to the running turn only (Codex\'s `turn/settings/update` changes the active '
    + 'turn\'s model, effort and reviewer and never later turns)?', covers: named('turn/settings/update') },
  { question: 'Should turn input and steering accept audio parts (Codex\'s `audio` and `localAudio` inputs)?', covers: named('turn/start', 'turn/steer') },
  { question: 'Should the Agent Protocol carry realtime voice sessions: audio input, an audio output stream, transcripts and the session\'s lifecycle?',
    covers: prefixed('thread/realtime/') },
  { question: 'Should a session have a goal (objective, status, token budget) that the application can set, read and clear, with an event when '
    + 'the harness updates or clears it?', covers: prefixed('thread/goal/') },
  { question: 'Should a session accept a shell command the user runs directly (Codex\'s `!` command) and publish its command item and output?',
    covers: named('thread/shellCommand') },
  { question: 'Should a session list the background processes its harness started, with operations to stop one or all of them?',
    covers: prefixed('thread/backgroundTerminals/') },
  { question: 'Should the application be able to overrule an action the harness\'s automatic reviewer already denied?',
    covers: named('thread/approveGuardianDeniedAction') },
  { question: 'Should the Agent Protocol report the verdicts of a harness\'s automatic approval reviewer (review started, decision and rationale, '
    + 'strict review required) as their own events or items?', covers: (entry) => entry.name.includes('autoApprovalReview') },
  { question: 'Should a session answer a side question from its context without adding it to the history, with a way to cancel it?',
    covers: prefixed('thread/sample') },
  { question: 'Should account quota, or a separate account usage read, carry account-wide token activity and per-thread cost estimates beside allowances?',
    covers: named('account/usage/read') },
  { question: 'Should the environment list the hooks in the user\'s and the project\'s configuration, not only hooks that an extension bundles?',
    covers: named('hooks/list') },
  { question: 'Should an application be able to register tools for a session and receive their calls as a request kind answered with the tool\'s result '
    + '(Codex\'s dynamic tools)?', covers: named('item/tool/call') },
  { question: 'Should a session carry a title the harness generates, with an event when the title changes?', covers: named('thread/name/updated') },
  { question: 'Should command items carry the input the harness writes to a running command\'s terminal, for example as a `command_input` stream?',
    covers: named('item/commandExecution/terminalInteraction') },
  { question: 'Should elicitation fields cover OpenAI\'s `openai/form` MCP extension, so the provider could declare it to MCP servers?',
    covers: named('extensions', 'mcpServerOpenaiFormElicitation') },
  { question: 'Should elicitation fields carry everything a harness form declares: more than 16 fields and 100 choices a field, a number kind with '
    + 'its minimum and maximum, a default the application preselects, a string format (email, URI, date, date-time) and minimum length, and a '
    + 'minimum selection count?', covers: named('item/tool/requestUserInput', 'mcpServer/elicitation/request') },
  { question: 'Should approval persistence include the turn, so an option can say it holds for the rest of the current turn (Codex\'s `turn` and '
    + '`strictAutoReview` permission grants)?', covers: named('item/permissions/requestApproval') },
];
