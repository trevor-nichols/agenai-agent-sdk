// ------------------------------------------------------------------------------------------------
//                unoffered.ts - What a Codex error answer proves the running Codex does not offer - Dependencies: displayText, protocol
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';

import { codexJsonWithoutCredentials, type CodexDisplay } from '../displayText.js';
import { codexRecord, type CodexJsonValue } from '../protocol.js';
import { CodexAppServerRequestError, type CodexUnoffered } from './contracts.js';

const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_REQUEST = -32600;
/** codex-cli 0.167.2 refuses a method or an input variant its request decoder does not know with -32600 and this text. */
const CODEX_UNKNOWN_VARIANT = /^Invalid request: unknown variant `([^`]+)`, expected one of (.*)$/su;

function unofferedBy(method: string, code: number | undefined, message: string): CodexUnoffered | undefined {
  if (code === JSON_RPC_METHOD_NOT_FOUND) return 'method';
  const [, variant, expected = ''] = code === JSON_RPC_INVALID_REQUEST ? CODEX_UNKNOWN_VARIANT.exec(message) ?? [] : [];
  // A parameter value equal to a method name is refused by its own enum, whose variants never include `initialize`.
  if (variant === method && expected.includes('`initialize`')) return 'method';
  return variant === 'localImage' ? 'image_input' : undefined;
}

/** Codex's JSON-RPC error, judged on its own text before the supplied credentials are replaced in it. */
export function codexRequestError(method: string, error: unknown, display: CodexDisplay): CodexAppServerRequestError {
  const { code, message, data } = codexRecord(error);
  const text = typeof message === 'string' ? message : '';
  const numericCode = typeof code === 'number' ? code : undefined;
  return new CodexAppServerRequestError(method, numericCode, display.withoutCredentials(text),
    codexJsonWithoutCredentials(data, display) as CodexJsonValue | undefined, unofferedBy(method, numericCode, text));
}

export function codexMethodUnoffered(error: unknown, method: string): boolean {
  return error instanceof CodexAppServerRequestError && error.method === method && error.unoffered === 'method';
}

/** Whether Codex refused `method` because its request decoder does not know `variant`, a value the provider sent. */
export function codexVariantUnoffered(error: unknown, method: string, variant: string): boolean {
  return error instanceof CodexAppServerRequestError && error.method === method && error.code === JSON_RPC_INVALID_REQUEST
    && CODEX_UNKNOWN_VARIANT.exec(error.message)?.[1] === variant;
}

export function codexImageInputUnoffered(error: unknown): boolean {
  return error instanceof CodexAppServerRequestError && error.unoffered === 'image_input';
}

/** Definitive for this Codex process, so retrying the same request cannot help. */
export function codexUnsupportedError(code: string, message: string): AgentError {
  return Object.freeze({ category: 'invalid_request', code, message, recovery: Object.freeze({ kind: 'none' }) });
}

/** An opening or turn this Codex process cannot perform; the agent host reports `agentError`'s code, category and recovery. */
export class CodexUnsupportedError extends Error {
  readonly agentError: AgentError;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CodexUnsupportedError';
    this.agentError = codexUnsupportedError(code, message);
  }
}
