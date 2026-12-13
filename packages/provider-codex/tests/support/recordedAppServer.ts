// ------------------------------------------------------------------------------------------------
//                recordedAppServer.ts - Recorded codex-cli 0.167.2 configuration and permission profile responses over stdio
// ------------------------------------------------------------------------------------------------

import type { CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import {
  CODEX_EFFECTIVE_CONFIGURATION,
  CODEX_RECORDED_USER_AGENT,
  createScriptedCodexProcess,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';

export type CodexRecordedCase = keyof typeof CODEX_EFFECTIVE_CONFIGURATION.cases;

export type CodexRecordedAnswer =
  | Readonly<{ result: CodexJsonValue }>
  | Readonly<{ error: Readonly<{ code: number; message: string; data?: CodexJsonValue }> }>;

/** A fixed answer, or one chosen from the request's params (a page for a cursor, say). */
export type CodexRecordedAnswerSource = CodexRecordedAnswer | ((params: CodexJsonObject) => CodexRecordedAnswer);

export interface CodexRecordedProcessOptions {
  /** The recorded `config/read` case; default `unset`. */
  readonly configuration?: CodexRecordedCase;
  /** Replaces a method's recorded answer, or answers a method the recording does not. */
  readonly answers?: Readonly<Record<string, CodexRecordedAnswerSource>>;
  /** Methods that never answer. */
  readonly silent?: ReadonlySet<string>;
}

/**
 * Answers the recorded methods and nothing else. Hand the result to the harness as a process, or return
 * its `process` from a spawner.
 */
export function codexRecordedProcess(options: CodexRecordedProcessOptions = {}): ScriptedCodexProcess {
  const answers: Readonly<Record<string, CodexRecordedAnswerSource>> = {
    'initialize': { result: { userAgent: CODEX_RECORDED_USER_AGENT } },
    'account/login/start': { result: { type: 'apiKey' } },
    'account/read': { result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } },
    'model/list': { result: CODEX_EFFECTIVE_CONFIGURATION.modelList },
    'configRequirements/read': { result: { requirements: null } },
    'config/read': { result: CODEX_EFFECTIVE_CONFIGURATION.cases[options.configuration ?? 'unset'].configRead },
    'permissionProfile/list': { result: CODEX_EFFECTIVE_CONFIGURATION.permissionProfileList },
    ...options.answers,
  };
  return createScriptedCodexProcess([], (message, process) => {
    if (!('id' in message) || !('method' in message)) return;
    const source = answers[message.method];
    const answer = typeof source === 'function' ? source(message.params ?? {}) : source;
    if (answer === undefined || options.silent?.has(message.method)) return;
    process.push({ id: message.id, ...answer });
    if (message.method === 'account/login/start' && 'result' in answer) {
      process.push({ method: 'account/login/completed', params: { loginId: null, success: true, error: null } });
    }
  });
}
