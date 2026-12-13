// ------------------------------------------------------------------------------------------------
//                frames.ts - What one Codex app-server stdout line carries - Dependencies: protocol, nativeTolerance, contracts
// ------------------------------------------------------------------------------------------------

import type {
  CodexAppServerErrorResponse,
  CodexAppServerInboundMessage,
  CodexJsonObject,
  CodexJsonRpcId,
  CodexJsonValue,
} from '../protocol.js';
import { codexMessageKindDeclared } from '../nativeTolerance.js';
import { CodexAppServerProcessTransportError } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Frames
// ------------------------------------------------------------------------------------------------

/** A line without JSON, or JSON that is no message kind of Codex's `JSONRPCMessage`. */
export type CodexStdoutNonMessage = 'blank' | 'unknown';

function isRequestId(value: unknown): value is CodexJsonRpcId {
  return typeof value === 'string' || Number.isInteger(value);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The message kind a JSON value is. Members a newer Codex adds (such as `emittedAtMs`) stay on the message;
 * a JSON-RPC member that defines another kind is dropped, so it never changes how the message is read.
 * JSON-RPC 1.0 peers send both `result` and `error` with the unused one null, and `id: null` on notifications.
 */
function inboundMessage(value: unknown): CodexAppServerInboundMessage | undefined {
  if (!isObject(value)) return undefined;
  const { id, method, result, error, params, ...added } = value;
  if (isRequestId(id) && isObject(error)) return { ...added, id, error: error as CodexAppServerErrorResponse['error'] };
  if (isRequestId(id) && 'result' in value) return { ...added, id, result: result as CodexJsonValue };
  if (typeof method !== 'string') return undefined;
  const message = 'params' in value ? { ...added, method, params: params as CodexJsonObject } : { ...added, method };
  return isRequestId(id) ? { ...message, id } : message;
}

/** JSON that is no message, or a notification or request of a kind codex-cli 0.167.2 does not declare. */
export function codexStdoutFrameUnknown(frame: CodexAppServerInboundMessage | CodexStdoutNonMessage): boolean {
  return frame === 'unknown' || (frame !== 'blank' && !codexMessageKindDeclared(frame));
}

/** Only a line that is not JSON fails the transport; its byte count, never its text, is kept. */
export function codexStdoutFrame(line: string): CodexAppServerInboundMessage | CodexStdoutNonMessage {
  if (line.trim() === '') return 'blank';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_invalid_stdout',
      'Codex app-server emitted invalid JSONL stdout.',
      { lineBytes: Buffer.byteLength(line) },
    );
  }
  return inboundMessage(parsed) ?? 'unknown';
}
