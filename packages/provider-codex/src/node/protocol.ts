// ------------------------------------------------------------------------------------------------
//                protocol.ts - Minimal Codex app-server JSON-RPC contracts
// ------------------------------------------------------------------------------------------------

export type CodexJsonPrimitive = string | number | boolean | null;
export type CodexJsonValue =
  | CodexJsonPrimitive
  | { readonly [key: string]: CodexJsonValue }
  | readonly CodexJsonValue[];
export type CodexJsonObject = { readonly [key: string]: CodexJsonValue };
export type CodexJsonRpcId = string | number;

export interface CodexAppServerRequest {
  readonly id: CodexJsonRpcId;
  readonly method: string;
  readonly params?: CodexJsonObject;
}

export interface CodexAppServerNotification {
  readonly method: string;
  readonly params?: CodexJsonObject;
}

export interface CodexAppServerSuccessResponse {
  readonly id: CodexJsonRpcId;
  readonly result: CodexJsonValue;
}

export interface CodexAppServerErrorResponse {
  readonly id: CodexJsonRpcId;
  readonly error: {
    readonly code?: number;
    readonly message: string;
    readonly data?: CodexJsonValue;
  };
}

export type CodexAppServerResponse =
  | CodexAppServerSuccessResponse
  | CodexAppServerErrorResponse;

export type CodexAppServerInboundMessage =
  | CodexAppServerNotification
  | CodexAppServerRequest
  | CodexAppServerResponse;

export type CodexAppServerOutboundMessage =
  | CodexAppServerNotification
  | CodexAppServerRequest
  | CodexAppServerResponse;

export function isCodexAppServerResponse(
  message: CodexAppServerInboundMessage,
): message is CodexAppServerResponse {
  return 'id' in message && ('result' in message || 'error' in message);
}

export function isCodexAppServerRequest(
  message: CodexAppServerInboundMessage,
): message is CodexAppServerRequest {
  return 'id' in message && 'method' in message && !('result' in message) && !('error' in message);
}

export function isCodexAppServerNotification(
  message: CodexAppServerInboundMessage,
): message is CodexAppServerNotification {
  return !('id' in message) && 'method' in message;
}

export function codexRecord(value: unknown): CodexJsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    ? value as CodexJsonObject
    : {};
}

export function codexString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function codexNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function codexIdString(value: unknown): string | undefined {
  const numericId = codexNumber(value);
  return numericId === undefined ? codexString(value) : String(numericId);
}

/** A key that keeps a JSON-RPC id's type, so the number `1` and the string `"1"` stay distinct requests. */
export function codexJsonRpcIdKey(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return `number:${value}`;
  if (typeof value === 'string') return `string:${value}`;
  return undefined;
}

export function codexTurnId(value: unknown): string | undefined {
  const record = codexRecord(value);
  return codexString(codexRecord(record.turn).id) ?? codexString(record.turnId);
}
