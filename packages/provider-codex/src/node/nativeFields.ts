// ------------------------------------------------------------------------------------------------
//                nativeFields.ts - Detects additive app-server fields - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { codexProjectNativeParams, codexProjectNativeReceipt, type CodexAdditiveField } from './nativeFieldShapes.js';
import { codexRecord, isCodexAppServerNotification, isCodexAppServerRequest, type CodexAppServerInboundMessage, type CodexJsonValue } from './protocol.js';

export { codexDeclaredItemFields, codexDeclaresItemKind } from './nativeFieldShapes.js';

const ENVELOPE_FIELDS = new Set(['id', 'method', 'params', 'result', 'error', 'trace', 'emittedAtMs', 'jsonrpc']);
const ERROR_FIELDS = new Set(['code', 'data', 'message']);
const INITIALIZE_FIELDS = new Set(['codexHome', 'platformFamily', 'platformOs', 'userAgent']);

function declaredFields<T>(value: T, fields: ReadonlySet<string>, found: CodexAdditiveField, path: readonly string[]): T {
  const entries = Object.entries(codexRecord(value));
  const kept = entries.filter(([field]) => {
    if (fields.has(field)) return true;
    found([...path, field]);
    return false;
  });
  return entries.length === kept.length ? value : Object.fromEntries(kept) as T;
}

/** Project native wire objects before correlation or publication reads them. */
export function codexDeclaredMessage(message: CodexAppServerInboundMessage, found: CodexAdditiveField): CodexAppServerInboundMessage {
  const frame = declaredFields(message, ENVELOPE_FIELDS, found, []);
  if ('error' in frame) {
    const error = declaredFields(frame.error, ERROR_FIELDS, found, ['error']);
    return error === frame.error ? frame : { ...frame, error };
  }
  const request = isCodexAppServerRequest(frame);
  if (!request && !isCodexAppServerNotification(frame)) return frame;
  const nativeParams = frame.params;
  const params = codexProjectNativeParams(frame.method, nativeParams, found);
  if (params === nativeParams) return frame;
  if (request && params && nativeParams) {
    // A request gets its own evidence projection. Codex still owns the complete
    // reply values under declared parameters, including decisions and grants.
    return { ...frame, params: Object.fromEntries(Object.keys(params).map((key) => [key, nativeParams[key]!])) };
  }
  return { ...frame, params };
}

/** The connection knows the response's method once it matches the receipt. */
export function codexDeclaredReceipt(method: string, result: CodexJsonValue, found: CodexAdditiveField): CodexJsonValue {
  if (method === 'initialize') return declaredFields(result, INITIALIZE_FIELDS, found, [method, 'result']);
  if (method !== 'turn/start') return codexProjectNativeReceipt(method, result, found);
  // The start receipt contains the same Turn as the native turn/started notification.
  const original = codexRecord(result);
  const receipt = codexProjectNativeParams('turn/started', original, (path) => found([method, 'result', ...path.slice(2)]));
  return receipt === original || receipt === undefined ? result : receipt;
}
