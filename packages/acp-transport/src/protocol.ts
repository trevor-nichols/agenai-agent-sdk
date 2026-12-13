// ------------------------------------------------------------------------------------------------
//                protocol.ts - Strict JSON-RPC envelope contracts - Dependencies: JSON bounds
// ------------------------------------------------------------------------------------------------

import { AcpProtocolError } from './errors.js';
import { assertBoundedAcpJson, isAcpPlainObject, type AcpJsonValue } from './json.js';
import type { AcpProtocolLimits } from './limits.js';

export type AcpRequestId = string | number;

export interface AcpRequestMessage {
  readonly jsonrpc: '2.0';
  readonly id: AcpRequestId;
  readonly method: string;
  readonly params?: AcpJsonValue;
}

export interface AcpNotificationMessage {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: AcpJsonValue;
}

export interface AcpErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: AcpJsonValue;
}

export type AcpResponseMessage =
  | { readonly jsonrpc: '2.0'; readonly id: AcpRequestId; readonly result: AcpJsonValue }
  | { readonly jsonrpc: '2.0'; readonly id: AcpRequestId; readonly error: AcpErrorObject };

export type AcpMessage = AcpRequestMessage | AcpNotificationMessage | AcpResponseMessage;

function hasExactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

export function acpRequestIdKey(id: AcpRequestId): string {
  return typeof id === 'string' ? `s:${id}` : `n:${id}`;
}

export function assertAcpRequestId(
  id: unknown,
  limits: AcpProtocolLimits,
): asserts id is AcpRequestId {
  if (typeof id === 'number') {
    if (!Number.isSafeInteger(id)) throw new AcpProtocolError('acp_request_id_invalid');
    return;
  }
  if (
    typeof id !== 'string'
    || id.length === 0
    || Buffer.byteLength(id, 'utf8') > limits.maxRequestIdBytes
    || /[\u0000-\u001f\u007f]/u.test(id)
  ) {
    throw new AcpProtocolError('acp_request_id_invalid');
  }
}

function assertMethod(method: unknown): asserts method is string {
  if (
    typeof method !== 'string'
    || method.length === 0
    || method.length > 240
    || /[\u0000-\u001f\u007f]/u.test(method)
  ) {
    throw new AcpProtocolError('acp_method_invalid');
  }
}

function admitKeys(value: Record<string, unknown>, keys: readonly string[], reason: string,
  onAdditiveEnvelope?: () => void): void {
  if (hasExactKeys(value, keys)) return;
  if (!onAdditiveEnvelope) throw new AcpProtocolError(reason);
  onAdditiveEnvelope();
}

function parseError(value: unknown, limits: AcpProtocolLimits, onAdditiveEnvelope?: () => void): AcpErrorObject {
  if (!isAcpPlainObject(value)) {
    throw new AcpProtocolError('acp_error_object_invalid');
  }
  admitKeys(value, ['code', 'message', 'data'], 'acp_error_object_invalid', onAdditiveEnvelope);
  if (!Number.isSafeInteger(value.code)) throw new AcpProtocolError('acp_error_code_invalid');
  if (typeof value.message !== 'string' || Buffer.byteLength(value.message, 'utf8') > 2_048) {
    throw new AcpProtocolError('acp_error_message_invalid');
  }
  if ('data' in value) assertBoundedAcpJson(value.data, limits);
  return { code: value.code as number, message: value.message,
    ...('data' in value ? { data: value.data as AcpJsonValue } : {}) };
}

export function parseAcpMessage(value: AcpJsonValue, limits: AcpProtocolLimits, onAdditiveEnvelope?: () => void): AcpMessage {
  if (!isAcpPlainObject(value)) throw new AcpProtocolError('acp_batch_or_non_object_denied');
  if (value.jsonrpc !== '2.0') throw new AcpProtocolError('acp_jsonrpc_version_invalid');

  const hasMethod = 'method' in value;
  const hasId = 'id' in value;
  if (hasMethod) {
    assertMethod(value.method);
    if ('result' in value || 'error' in value) {
      throw new AcpProtocolError(hasId ? 'acp_request_envelope_invalid' : 'acp_notification_envelope_invalid');
    }
    if ('params' in value) assertBoundedAcpJson(value.params, limits);
    const message = { jsonrpc: '2.0' as const, method: value.method,
      ...('params' in value ? { params: value.params as AcpJsonValue } : {}) };
    if (hasId) {
      admitKeys(value, ['jsonrpc', 'id', 'method', 'params'], 'acp_request_envelope_invalid', onAdditiveEnvelope);
      assertAcpRequestId(value.id, limits);
      return { ...message, id: value.id };
    }
    admitKeys(value, ['jsonrpc', 'method', 'params'], 'acp_notification_envelope_invalid', onAdditiveEnvelope);
    return message;
  }

  if (!hasId || 'params' in value) {
    throw new AcpProtocolError('acp_response_envelope_invalid');
  }
  admitKeys(value, ['jsonrpc', 'id', 'result', 'error'], 'acp_response_envelope_invalid', onAdditiveEnvelope);
  assertAcpRequestId(value.id, limits);
  const hasResult = 'result' in value;
  const hasError = 'error' in value;
  if (hasResult === hasError) throw new AcpProtocolError('acp_response_outcome_invalid');
  if (hasResult) {
    assertBoundedAcpJson(value.result, limits);
    return { jsonrpc: '2.0', id: value.id, result: value.result };
  }
  return { jsonrpc: '2.0', id: value.id, error: parseError(value.error, limits, onAdditiveEnvelope) };
}
