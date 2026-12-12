// ------------------------------------------------------------------------------------------------
//                unknownMessages.ts - One policy for additive Grok and ACP notifications
// ------------------------------------------------------------------------------------------------

import { createAcpClient, type AcpAdditiveInbound, type AcpClient, type AcpJsonValue, type CreateAcpClientOptions } from '@agen-ai/acp-transport';
import { emitGrokBuildDiagnostic, protectGrokBuildAcpError } from './diagnostics.js';
import { grokBuildLogPaths } from './environmentVariables.js';
import { recordGrokBuildValue } from './nativeShape.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

const KNOWN_EXTENSION_UPDATES = new Set([
  'agent_message_chunk', 'agent_thought_chunk', 'auto_compact_completed', 'available_commands_update',
  'config_option_update', 'current_mode_update', 'hook_execution', 'interaction_resolved', 'model_changed',
  'pending_interaction', 'plan', 'response_completed', 'session_info_update', 'session_summary_generated',
  'subagent_finished', 'subagent_progress', 'subagent_spawned', 'tool_call', 'tool_call_update', 'turn_completed', 'user_message_chunk',
]);

const END_STATUSES: ReadonlyMap<unknown, 'completed' | 'failed' | 'canceled'> = new Map([
  ['completed', 'completed'], ['failed', 'failed'], ['cancelled', 'canceled'], ['canceled', 'canceled'],
]);

export function grokBuildSubagentTerminalStatus(value: unknown): 'completed' | 'failed' | 'canceled' {
  return END_STATUSES.get(value) ?? 'failed';
}

type MessageBoundaryOptions = Pick<GrokBuildNativeRuntimeOptions, 'env' | 'onDiagnostic' | 'credentialGuard'>;

function createGrokBuildUnknownMessagePolicy(options: MessageBoundaryOptions) {
  const report = (reasonCode: string) => emitGrokBuildDiagnostic(options.onDiagnostic, {
    reasonCode, exitCode: null, signal: null, stderrBytes: 0, harnessLogs: grokBuildLogPaths(options.env),
  }, options.credentialGuard);
  const ignoreSessionUpdate = () => report('grok_build_acp_unknown_session_update');
  return Object.freeze({
    clientOptions: {
      unknownExtensionPolicy: 'standard',
      onUnknownSessionUpdate: ignoreSessionUpdate,
      additiveInboundMessages: { onAccepted: (kind: AcpAdditiveInbound) => report({
          envelope_field: 'grok_build_acp_additive_envelope_field',
          notification_variant: 'grok_build_acp_additive_update_variant',
          notification_method: 'grok_build_acp_unknown_session_notification',
          response_variant: 'grok_build_acp_additive_response_variant',
          prompt_stop_reason: 'grok_build_acp_unknown_prompt_stop_reason',
          reverse_request_variant: 'grok_build_acp_additive_reverse_variant',
          reverse_method: 'grok_build_acp_unknown_reverse_method',
        }[kind]) },
      onUnknownExtensionNotification: () => report('grok_build_acp_unknown_extension_notification'),
    } as const,
    project(method: string, params: AcpJsonValue | undefined): AcpJsonValue | undefined {
      if (method !== 'session/update' && method !== '_x.ai/session_notification' && method !== '_x.ai/session/update') return params;
      const update = recordGrokBuildValue(recordGrokBuildValue(params).update);
      if (typeof update.sessionUpdate !== 'string' || !KNOWN_EXTENSION_UPDATES.has(update.sessionUpdate)) {
        ignoreSessionUpdate();
        return undefined;
      }
      if (update.sessionUpdate === 'subagent_finished' && !END_STATUSES.has(update.status)) {
        report('grok_build_acp_unknown_subagent_terminal_status');
      }
      return params;
    },
  });
}

export function createGrokBuildAcpClient(
  options: MessageBoundaryOptions,
  client: Omit<CreateAcpClientOptions, keyof ReturnType<typeof createGrokBuildUnknownMessagePolicy>['clientOptions']>,
) {
  const policy = createGrokBuildUnknownMessagePolicy(options);
  const guard = options.credentialGuard;
  const connection = createAcpClient({ ...client, ...policy.clientOptions,
    onFatalError: (error) => client.onFatalError?.(guard ? protectGrokBuildAcpError(error, guard) : error),
    notificationHandlers: Object.fromEntries(Object.entries(client.notificationHandlers ?? {}).map(([method, handle]) => [
      method, (context) => {
        const params = policy.project(method, context.params);
        if (params !== undefined) return handle({ ...context, params });
      },
    ])),
  });
  if (!guard) return connection;
  return Object.freeze<AcpClient>({
    ...connection,
    closed: connection.closed.then((closed) => closed.error
      ? { ...closed, error: protectGrokBuildAcpError(closed.error, guard) } : closed),
    request(method, params, requestOptions) {
      return connection.request(method, params, requestOptions).catch((error: unknown) => {
        throw protectGrokBuildAcpError(error, guard);
      });
    },
  });
}
