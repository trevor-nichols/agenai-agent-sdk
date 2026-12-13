// ------------------------------------------------------------------------------------------------
//                peer.ts - Scripted Grok Build ACP peer - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { StartGrokBuildProcessInput } from '../node/nativeProcess.js';
import {
  GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption,
  type GrokBuildJson as Json, type GrokBuildPeerMessage, type GrokBuildPeerScript,
} from './recordings.js';

// Source-derived behavior below uses Grok Build's 1.0.45 source (559751fd), with paths under xai-grok-shell/src/agent.

/**
 * 1.0.88 advertises its methods from its credential environment: the API key method with `XAI_API_KEY`,
 * only the external provider with `GROK_AUTH_PROVIDER_COMMAND`, and its cached login otherwise.
 */
function recordedInitializeFor(initialize: Json, env: Readonly<Record<string, string>>): Record<string, Json> {
  const recorded = initialize as Record<string, Json>;
  const meta = recorded._meta as Record<string, Json>;
  const grokCom = { id: 'grok.com', name: 'Grok', description: 'Sign in with Grok' };
  if (env.XAI_API_KEY !== undefined) {
    return { ...recorded, authMethods: [{ id: 'xai.api_key', name: 'xAI API key', description: 'Use XAI_API_KEY' }, grokCom],
      _meta: { ...meta, defaultAuthMethodId: 'xai.api_key' } };
  }
  if (env.GROK_AUTH_PROVIDER_COMMAND !== undefined) {
    return { ...recorded, authMethods: [{ ...grokCom, _meta: { external_provider: true } }], _meta: { ...meta, defaultAuthMethodId: null } };
  }
  return recorded;
}

function record(value: Json | undefined): Readonly<Record<string, Json>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** The synthetic peer models the independently observed acknowledgement in native 1.0.77 traffic. */
function nativeAcknowledgement(method: string, params: Json, result: Json | undefined) {
  const values = record(params);
  const outcome = record(result).outcome;
  if (outcome === undefined || outcome === 'cancelled' || record(outcome).outcome === 'cancelled') return;
  const requestingTool = record(values.toolCall);
  const requestingSession = record(requestingTool._meta)['x.ai/requestingSessionId'];
  const sessionId = typeof requestingSession === 'string' ? requestingSession : values.sessionId;
  const toolCallId = method === 'session/request_permission' ? requestingTool.toolCallId : values.toolCallId;
  if (typeof sessionId !== 'string' || typeof toolCallId !== 'string') return;
  return {
    method: '_x.ai/session_notification',
    params: { sessionId, update: { sessionUpdate: 'interaction_resolved', tool_call_id: toolCallId } },
  };
}

export function connectScriptedGrokBuildPeer({
  input, output, launch, script, onMessage, onError,
}: {
  input: Readable;
  output: Writable;
  launch: StartGrokBuildProcessInput;
  script: GrokBuildPeerScript;
  onMessage?: (message: GrokBuildPeerMessage) => void;
  onError: (error: unknown) => void;
}) {
  const recorded = GROK_BUILD_RECORDED_INITIALIZE();
  let nextId = 1_000;
  let closed = false;
  const pending = new Map<number | string, (message: GrokBuildPeerMessage) => void>();
  const configuration = new Map<string, Json>();
  let models: Json[] = [];
  let defaultModel = String(record(record(record(recorded.initialize)._meta).modelState).currentModelId);
  let model = defaultModel;
  let effort: Json | undefined;
  const rememberModels = (state: Json | undefined) => {
    const { availableModels } = record(state);
    if (Array.isArray(availableModels)) models = availableModels;
  };
  const reasoningMenu = (target: string) => {
    const row = models.find((candidate) => record(candidate).modelId === target);
    const meta = record(record(row)._meta);
    const menu = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts.map(record) : [];
    return { menu, fallback: meta.reasoningEffort,
      plain: row !== undefined && meta.supportsReasoningEffort === undefined && meta.reasoningEfforts === undefined };
  };
  const resolveEffort = (menu: readonly Readonly<Record<string, Json>>[], selector: Json | undefined) =>
    menu.find((entry) => (entry.id ?? entry.value) === selector);
  const rememberSession = (response: Json) => {
    const { configOptions, models: modelState } = record(response);
    rememberModels(modelState);
    configuration.clear();
    if (Array.isArray(configOptions)) {
      for (const option of configOptions) {
        const id = record(option).id;
        if (typeof id === 'string') configuration.set(id, option);
      }
    }
    const reported = record(configuration.get('model')).currentValue ?? record(modelState).currentModelId;
    model = typeof reported === 'string' ? reported : defaultModel;
    const selectedEffort = record(configuration.get('reasoning_effort')).currentValue;
    effort = resolveEffort(reasoningMenu(model).menu, selectedEffort)?.value ?? selectedEffort;
  };
  const sessionReply = (method: 'session/new' | 'session/load', response: Json): Json => {
    // Source-derived (mvp_agent/session_setup.rs:461-472): Grok assigns a fresh UUID to a new session.
    const result = method === 'session/new' && script.freshSessionIds ? { ...record(response), sessionId: randomUUID() } : response;
    rememberSession(result);
    return result;
  };
  const write = (message: Record<string, Json>) => {
    if (!closed) output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const notify: import('./recordings.js').GrokBuildPeerTurn['notify'] = (method, params, envelope) => {
    // Source-derived (remote_config/manager/mod.rs:781-801, mvp_agent/agent_ops.rs:3280-3296):
    // the refresh and subsequent session replies use the manager's current rows.
    if (method === '_x.ai/models/update' && !script.injectStaleModelsOnRefresh) rememberModels(params);
    write({ ...envelope, method, params });
  };
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line: string) => {
    const message = JSON.parse(line) as GrokBuildPeerMessage;
    onMessage?.(message);
    void handle(message).catch(onError);
  });
  const respond = (id: number | string, result: Json) => write({ id, result });
  const reject = (id: number | string, code: number) => write({ id, error: { code, message: 'Configuration request rejected' } });
  const reverseRequest: import('./recordings.js').GrokBuildPeerTurn['request'] = (method, requestParams, options) => new Promise((resolve) => {
    const recordedId = options?.envelope?.id;
    const id = options?.id ?? (typeof recordedId === 'string' || typeof recordedId === 'number' ? recordedId : nextId++);
    pending.set(id, (message) => {
      const acknowledgement = options?.acknowledge === false ? undefined : nativeAcknowledgement(method, requestParams, message.result);
      if (acknowledgement !== undefined) write(acknowledgement);
      resolve(message);
    });
    write({ ...options?.envelope, id, method, params: requestParams });
  });
  const announceCommands = (sessionId: Json) => {
    if (script.commands) {
      write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: script.commands } } });
    }
  };
  const modelState = (sessionModel: Json): Json => ({ currentModelId: sessionModel, availableModels: models.flatMap((row) => {
    const entry = record(row);
    // Initialize metadata in older fixtures can omit the required ACP session-row name.
    return typeof entry.modelId === 'string' ? [{ ...entry, name: entry.name ?? entry.modelId }] : [];
  }) });
  const setOption = (id: string, value: string) => {
    configuration.set(id, { ...record(configuration.get(id)), ...record(grokBuildConfigOption(id, value)) });
  };
  function setConfiguration(requestId: string | number, { configId, value, sessionId }: Record<string, Json>) {
    // Source-derived (handlers/config_option.rs:18-47): only model and effort selectors accept string values.
    if ((configId !== 'model' && configId !== 'reasoning_effort') || typeof value !== 'string') return reject(requestId, -32602);
    const { menu, fallback, plain } = reasoningMenu(configId === 'model' ? value : model);
    if (configId === 'model') {
      model = value;
      // Source-derived (handlers/model_switch.rs:154-170): carry the canonical effort on a supporting model.
      // An absent or incomplete fixture row is injected and leaves the prior effort alone.
      effort = plain ? undefined : effort ?? fallback;
      setOption(configId, value);
    } else {
      // Source-derived (handlers/model_switch.rs:301-316, mvp_agent/agent_ops.rs:3378-3444): resolve before effect.
      const resolved = resolveEffort(menu, value);
      if (plain || (menu.length > 0 && resolved === undefined)) return reject(requestId, -32602);
      effort = resolved?.value ?? value;
    }
    // Source-derived (session_config.rs:137-176): report the current canonical effort even when unlisted.
    if (typeof effort === 'string') {
      const current = menu.find((entry) => entry.value === effort);
      setOption('reasoning_effort', String(current?.id ?? effort));
    } else {
      configuration.delete('reasoning_effort');
    }
    const configOptions = [...configuration.values()];
    const response = { configOptions };
    // Source-derived (handlers/model_switch.rs:264-274,327-343, handlers/config_option.rs:35-41): both setters announce both updates.
    // Injected schedule: the gateway's enqueue order does not fix delivery relative to the response.
    if (script.configNotificationsAfterReply) respond(requestId, response);
    write({ method: '_x.ai/session_notification', params: {
      sessionId: sessionId ?? null, update: { sessionUpdate: 'model_changed', model_id: model,
        ...(effort === undefined ? {} : { reasoning_effort: effort }) },
    } });
    write({ method: 'session/update', params: { sessionId: sessionId ?? null,
      update: { sessionUpdate: 'config_option_update', configOptions },
    } });
    if (!script.configNotificationsAfterReply) respond(requestId, response);
  }
  async function handle(message: GrokBuildPeerMessage) {
    if (message.method === undefined && message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    const scripted = script.onRequest?.(message, notify, reverseRequest);
    const custom = scripted instanceof Promise ? await scripted : scripted;
    if (custom !== undefined && message.id !== undefined) {
      const { method } = message;
      return respond(message.id, method === 'session/new' || method === 'session/load' ? sessionReply(method, custom) : custom);
    }
    const errorCode = script.requestError?.(message);
    if (errorCode !== undefined && message.id !== undefined) return reject(message.id, errorCode);
    const params = (message.params ?? {}) as Record<string, Json>;
    switch (message.method) {
      case 'initialize': {
        const advertised = recordedInitializeFor(recorded.initialize, launch.env);
        const result = typeof script.initialize === 'function' ? script.initialize(advertised) : script.initialize ?? advertised;
        // Recorded 1.0.88 initialize rows, or the script's replacement catalog.
        const state = record(record(record(result)._meta).modelState);
        if (typeof state.currentModelId === 'string') defaultModel = state.currentModelId;
        rememberModels(state);
        return respond(message.id!, result);
      }
      case 'authenticate':
        if (!script.authenticate) return respond(message.id!, {});
        try {
          return respond(message.id!, await script.authenticate(message.params ?? null, launch));
        } catch {
          return write({ id: message.id!, error: { code: -32000, message: 'Authentication failed' } });
        }
      case 'session/new': {
        const original = record(recorded.sessionNew);
        // Source-derived (mvp_agent/session_setup.rs:864-871,919,1375-1385): build session rows from the current catalog.
        const result = sessionReply('session/new', script.sessionNew ?? { ...original, models: modelState(record(original.models).currentModelId ?? null) });
        respond(message.id!, result);
        return announceCommands(record(result).sessionId ?? null);
      }
      case 'session/load': {
        const result = sessionReply('session/load', script.sessionLoad ?? { models: modelState(record(record(recorded.sessionNew).models).currentModelId ?? null) });
        respond(message.id!, result);
        return announceCommands(params.sessionId ?? null);
      }
      case 'session/set_config_option': return setConfiguration(message.id!, params);
      case 'session/set_mode':
        write({ method: 'session/update', params: { sessionId: params.sessionId ?? null, update: { sessionUpdate: 'current_mode_update', currentModeId: params.modeId ?? null } } });
        return respond(message.id!, {});
      case 'session/cancel': return script.onCancel?.(message.params ?? null);
      case 'session/prompt': {
        const meta = (params._meta ?? {}) as Record<string, Json>;
        const result = await script.onPrompt?.({
          prompt: message,
          promptId: String(meta.promptId ?? 'prompt-1'),
          notify,
          respond,
          request: reverseRequest,
        });
        return respond(message.id!, result ?? { stopReason: 'end_turn', _meta: {} });
      }
      default:
        if (message.id !== undefined && (message.method === '_x.ai/session/fork' || message.method === '_x.ai/session/info')) {
          return write({ id: message.id, error: { code: -32601, message: 'Method not found' } });
        }
        if (message.id !== undefined) respond(message.id, { result: { skills: [], plugins: [], servers: [] } });
    }
  }
  return () => {
    closed = true;
    lines.close();
    pending.clear();
  };
}
