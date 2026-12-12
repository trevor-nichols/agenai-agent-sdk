// ------------------------------------------------------------------------------------------------
//                permissionBridge.ts - Grok ACP permission requests with every native option
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue, AcpRequestId } from '@agen-ai/acp-transport';
import { AGENT_APPROVAL_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';

import type { GrokBuildNativeRequest } from './nativeRequests.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type GrokBuildPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface GrokBuildPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: string;
}

export interface GrokBuildPermissionRequest {
  readonly requestId: AcpRequestId;
  readonly providerSessionId: string;
  readonly requestingSessionId: string;
  readonly toolCall: Readonly<{
    toolCallId: string;
    title?: string;
    kind?: string;
    toolName?: string;
  }>;
  readonly options: readonly GrokBuildPermissionOption[];
}

export class GrokBuildPermissionBridgeError extends Error {
  constructor(readonly reasonCode: string) {
    super('The Grok Build permission request is malformed.');
    this.name = 'GrokBuildPermissionBridgeError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Normalization
// ------------------------------------------------------------------------------------------------

const SAFE_IDENTIFIER = /^[^\u0000-\u001f\u007f]{1,256}$/u;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

function safeString(value: unknown, maxBytes = 1_024): string | undefined {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value) && Buffer.byteLength(value, 'utf8') <= maxBytes
    ? value
    : undefined;
}

/** Preserve the entire menu or refuse to publish it when Agent Protocol cannot represent it. */
export function parseGrokBuildPermissionRequest(request: GrokBuildNativeRequest): GrokBuildPermissionRequest {
  const toolCall = record(request.params.toolCall);
  const toolCallId = safeString(toolCall.toolCallId, 512);
  if (!toolCallId) throw new GrokBuildPermissionBridgeError('grok_build_permission_tool_call_id_invalid');
  const providerSessionId = safeString(request.params.sessionId, 160);
  if (!providerSessionId) throw new GrokBuildPermissionBridgeError('grok_build_permission_session_invalid');
  const seen = new Set<string>();
  const menu = request.params.options;
  if (!Array.isArray(menu) || menu.length === 0 || menu.length > AGENT_APPROVAL_OPTIONS_MAX_LENGTH) {
    throw new GrokBuildPermissionBridgeError('grok_build_permission_options_invalid');
  }
  const options = menu.map((value): GrokBuildPermissionOption => {
    const { optionId, name, kind, description, _meta } = record(value);
    if (typeof optionId !== 'string' || !optionId || seen.has(optionId)
      || typeof name !== 'string' || typeof kind !== 'string' || !kind) {
      throw new GrokBuildPermissionBridgeError('grok_build_permission_options_invalid');
    }
    seen.add(optionId);
    const detail = description ?? record(_meta).description;
    return Object.freeze({ optionId, name, kind,
      ...(typeof detail === 'string' ? { description: detail } : {}),
    });
  });
  const tool = record(record(toolCall._meta)['x.ai/tool']);
  const title = typeof toolCall.title === 'string' ? toolCall.title : undefined;
  const kind = safeString(toolCall.kind, 64);
  const toolName = safeString(tool.name, 128);
  return Object.freeze({
    requestId: request.requestId,
    providerSessionId,
    requestingSessionId: request.requestingSessionId || providerSessionId,
    toolCall: Object.freeze({
      toolCallId,
      ...(title === undefined ? {} : { title }),
      ...(kind === undefined ? {} : { kind }),
      ...(toolName === undefined ? {} : { toolName }),
    }),
    options: Object.freeze(options),
  });
}

export function grokBuildPermissionSelection(optionId: string): AcpJsonValue {
  return { outcome: { outcome: 'selected', optionId } };
}
