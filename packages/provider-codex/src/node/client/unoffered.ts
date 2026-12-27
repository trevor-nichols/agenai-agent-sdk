// ------------------------------------------------------------------------------------------------
//                unoffered.ts - What a Codex error answer proves the running Codex does not offer - Dependencies: displayText, protocol
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';

import { codexJsonWithoutCredentials, type CodexDisplay } from '../displayText.js';
import { codexRecord, type CodexJsonValue } from '../protocol.js';
import { CodexAppServerRequestError, type CodexLoginVariant, type CodexUnoffered } from './contracts.js';

const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_REQUEST = -32600;
/** codex-cli 0.167.2 refuses a method or an input variant its request decoder does not know with -32600 and this text. */
const CODEX_UNKNOWN_VARIANT = /^Invalid request: unknown variant `([^`]+)`, expected one of (.*)$/su;

function unofferedBy(method: string, code: number | undefined, message: string): CodexUnoffered | undefined {
  if (code === JSON_RPC_METHOD_NOT_FOUND) return 'method';
  const [, variant, expected = ''] = code === JSON_RPC_INVALID_REQUEST ? CODEX_UNKNOWN_VARIANT.exec(message) ?? [] : [];
  // A parameter value equal to a method name is refused by its own enum, whose variants never include `initialize`.
  if (variant === method && expected.includes('`initialize`')) return 'method';
  if (method === 'account/login/start' && (variant === 'apiKey' || variant === 'chatgpt' || variant === 'chatgptDeviceCode')) {
    return variant;
  }
  return variant === 'localImage' ? 'image_input' : undefined;
}

const AUTH_ERROR_PATTERN =
  /(?:auth|login|credential|token|unauthori[sz]ed|forbidden|api[_-]?key|not authenticated|401|403)/i;

function authenticationFailure(message: string, data: unknown) {
  return AUTH_ERROR_PATTERN.test(message) || AUTH_ERROR_PATTERN.test(JSON.stringify(data ?? null));
}

export function isCodexAuthProbeError(error: unknown): boolean {
  if (error instanceof CodexAppServerRequestError) {
    return error.code === 401 || error.code === 403
      || (error.authenticationFailure ?? authenticationFailure(error.message, error.data));
  }
  return error instanceof Error && AUTH_ERROR_PATTERN.test(error.message);
}

/** Codex's JSON-RPC error, judged on its own text before the supplied credentials are replaced in it. */
export function codexRequestError(
  method: string, error: unknown, display: CodexDisplay, protects?: (value: string) => boolean,
): CodexAppServerRequestError {
  const { code, message, data } = codexRecord(error);
  const text = typeof message === 'string' ? message : '';
  const numericCode = typeof code === 'number' ? code : undefined;
  // Verified probes withhold all native text until identity is known. Retain only the
  // classification needed to offer login, using the same rule as ordinary readiness.
  const authFailure = protects && (method === 'account/read' || method === 'model/list')
    ? authenticationFailure(text, data) : undefined;
  const diagnostic = protects ? {
    withoutCredentials: (value: string) => protects(value) ? '[REDACTED]' : display.withoutCredentials(value),
  } : display;
  return new CodexAppServerRequestError(method, numericCode, diagnostic.withoutCredentials(text),
    codexJsonWithoutCredentials(data, diagnostic) as CodexJsonValue | undefined, unofferedBy(method, numericCode, text), authFailure);
}

export function codexMethodUnoffered(error: unknown, method: string): boolean {
  return error instanceof CodexAppServerRequestError && error.method === method && error.unoffered === 'method';
}

/** The capability was identified before the refusal text was masked. */
export function codexLoginVariantUnoffered(error: unknown, variant: CodexLoginVariant): boolean {
  return error instanceof CodexAppServerRequestError && error.method === 'account/login/start' && error.unoffered === variant;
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
