// ------------------------------------------------------------------------------------------------
//                inboundPolicy.ts - One opt-in boundary for incoming ACP variants and methods
// ------------------------------------------------------------------------------------------------

import type { AcpAdditiveInbound, CreateAcpClientOptions } from './clientContracts.js';
import { parseBoundedAcpJson } from './json.js';
import type { AcpProtocolLimits } from './limits.js';
import { parseAcpMessage } from './protocol.js';
import type { AcpSchemaValidator } from './schema.js';

export function createAcpInboundPolicy(schema: AcpSchemaValidator, options: CreateAcpClientOptions) {
  const { additiveInboundMessages: inbound, unknownExtensionPolicy, unknownSessionUpdates } = options;
  const observe = (kind: AcpAdditiveInbound, legacy?: () => void) => {
    try {
      if (inbound) inbound.onAccepted(kind);
      else legacy?.();
    } catch { /* Diagnostic observers do not own the connection. */ }
  };
  return {
    parseFrame(frame: string, limits: AcpProtocolLimits) {
      let additive = false;
      const message = parseAcpMessage(parseBoundedAcpJson(frame, limits), limits, inbound ? () => { additive = true; } : undefined);
      if (additive) observe('envelope_field');
      return message;
    },
    validateNotification(method: string, value: unknown): boolean {
      if (method === 'session/update' && (inbound || unknownSessionUpdates === 'ignore')
        && schema.isAdditiveSessionUpdate?.(value)) {
        if (options.onUnknownSessionUpdate) {
          try { options.onUnknownSessionUpdate(); } catch { /* Observer only. */ }
        } else observe('notification_variant');
        return false;
      }
      const nested = options.additiveSessionUpdateVariants?.onAccepted;
      schema.validate('client', method, 'notification', value, inbound || (method === 'session/update' && nested)
        ? () => observe('notification_variant', nested) : undefined);
      return true;
    },
    validateResponse(method: string, value: unknown): void {
      const prompt = options.additivePromptStopReasons?.onAccepted;
      if ((inbound || prompt) && schema.isAdditivePromptStopReason?.(method, value)) {
        observe('prompt_stop_reason', prompt);
        return;
      }
      schema.validate('agent', method, 'response', value, inbound ? () => observe('response_variant') : undefined);
    },
    validateReverse(method: string, value: unknown): void {
      schema.validate('client', method, 'request', value, inbound ? () => observe('reverse_request_variant') : undefined);
    },
    admitUnknownNotification(method: string): boolean {
      if (unknownExtensionPolicy === 'standard' && method.startsWith('_')) {
        try { options.onUnknownExtensionNotification?.(); } catch { /* Observer only. */ }
        return true;
      }
      if ((!inbound && (!options.additiveNotificationMethods || method.startsWith('$/') || method.startsWith('_')))
        || (['agent', 'client', 'protocol'] as const).some((side) =>
          schema.hasMethod(side, method, 'request') || schema.hasMethod(side, method, 'notification'))) return false;
      observe('notification_method', options.additiveNotificationMethods?.onIgnored);
      return true;
    },
    admitUnknownReverse(method: string): boolean {
      if (unknownExtensionPolicy === 'standard' && method.startsWith('_')) {
        if (inbound) observe('reverse_method');
        return true;
      }
      if (!inbound) return false;
      observe('reverse_method');
      return true;
    },
  };
}
