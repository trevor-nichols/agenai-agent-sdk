// ------------------------------------------------------------------------------------------------
//                script.ts - Recorded Codex turns and the scripted app-server's answers
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from './fixtures/effectiveConfiguration.js';
import { CODEX_FILE_CHANGE_TURN } from './fixtures/fileChangeTurn.js';
import { CODEX_NATIVE_SUBAGENT_TURN } from './fixtures/nativeSubagentTurn.js';

/** One recorded turn: what Codex sends before its approval request, the request, and what follows the answer. */
export interface CodexRecordedTurn {
  readonly threadId: string;
  readonly turnId: string;
  readonly beforeApproval: readonly CodexAppServerInboundMessage[];
  readonly approval?: CodexAppServerRequest;
  readonly afterApproval: readonly CodexAppServerInboundMessage[];
}

export const CODEX_RECORDED_TURNS = Object.freeze({
  'native-subagent-turn': CODEX_NATIVE_SUBAGENT_TURN as unknown as CodexRecordedTurn,
  'file-change-turn': CODEX_FILE_CHANGE_TURN as unknown as CodexRecordedTurn,
});

export type CodexRecordedTurnName = keyof typeof CODEX_RECORDED_TURNS;

export const CODEX_RECORDED_USER_AGENT = 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown';

/** What a scripted Codex answers; every field has a recorded default. */
export interface CodexScript {
  /** Played in order, one per `turn/start` across every process of one spawner. */
  readonly turns?: readonly (CodexRecordedTurnName | CodexRecordedTurn)[];
  /** Turns chosen by the turn's first text input instead, when one matches. */
  readonly turnsByPrompt?: Readonly<Record<string, CodexRecordedTurnName | CodexRecordedTurn>>;
  /** What `account/read` reports when no API key logged in: a ChatGPT login (default), a stored API key, or none. */
  readonly account?: 'chatgpt' | 'apiKey' | 'none';
  readonly planType?: string;
  readonly userAgent?: string;
  /** Replaces `{{imagePath}}`, where a recording names the image Codex saved. */
  readonly imagePath?: string;
}

/** Every recorded message with its main thread renamed to the session's and `/workspace` placed at the session's directory. */
export function placeRecordedTurn(
  turn: CodexRecordedTurn,
  place: Readonly<{ threadId: string; workingDirectory?: string; imagePath?: string }>,
): CodexRecordedTurn {
  let text = JSON.stringify(turn).replaceAll(JSON.stringify(turn.threadId), JSON.stringify(place.threadId));
  if (place.imagePath !== undefined) text = text.replaceAll('{{imagePath}}', JSON.stringify(place.imagePath).slice(1, -1));
  if (place.workingDirectory !== undefined) {
    const directory = JSON.stringify(place.workingDirectory).slice(1, -1);
    text = text.replaceAll('"/workspace"', `"${directory}"`).replaceAll('"/workspace/', `"${directory}/`);
  }
  return JSON.parse(text) as CodexRecordedTurn;
}

export function recordedTurn(turn: CodexRecordedTurnName | CodexRecordedTurn): CodexRecordedTurn {
  return typeof turn === 'string' ? CODEX_RECORDED_TURNS[turn] : turn;
}

export const CODEX_RECORDED_MODEL_LIST = CODEX_EFFECTIVE_CONFIGURATION.modelList;
export const CODEX_RECORDED_CONFIG_READ = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead;
export const CODEX_RECORDED_PERMISSION_PROFILE_LIST = CODEX_EFFECTIVE_CONFIGURATION.permissionProfileList;

/** `account/login/completed` after Codex accepted an API key: an API-key login has no login id. */
export const CODEX_API_KEY_LOGIN_COMPLETED = Object.freeze({ loginId: null, success: true, error: null });

/**
 * Codex's `CancelLoginAccountResponse` variants, and the `account/login/completed` it sends once it honored a cancel:
 * `notFound` when no login with that id is pending.
 */
export const CODEX_LOGIN_CANCEL_RESULTS = Object.freeze({
  canceled: Object.freeze({ status: 'canceled' }),
  notFound: Object.freeze({ status: 'notFound' }),
  completed: (loginId: string) => ({ loginId, success: false, error: 'Login was canceled.' }),
});

/** Codex's `LogoutAccountResponse` (an empty object) and the `account/updated` that follows it. */
export const CODEX_LOGOUT_RESULTS = Object.freeze({
  result: Object.freeze({}),
  updated: Object.freeze({ authMode: null, planType: null }),
});
