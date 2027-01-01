// ------------------------------------------------------------------------------------------------
//                ownership.ts - Bind one ACP process to a fresh, idle Grok Build session
// ------------------------------------------------------------------------------------------------

import type { AcpClient, AcpJsonValue, AcpRequestOptions } from '@agen-ai/acp-transport';
import { createAcpStandardSessionOperations } from '@agen-ai/acp-transport/client';
import { ControlError, type ControlReasonCode } from '@agen-ai/provider-kit';

import type { GrokBuildAuthMode } from '../../authenticationRoute.js';
import { isGrokBuildReservationId } from '../../controlTypes.js';
import type { InitializeGrokBuildAcpSessionInput } from '../acpLifecycle.js';
import { GROK_BUILD_AUTH_INFO_METHOD, GROK_BUILD_MODELS_LIST_METHOD, GROK_BUILD_QUEUE_CHANGED_METHOD, GROK_BUILD_SESSIONS_LIST_METHOD } from '../acpExtensions.js';
import { grokBuildPromptIdentity, recordGrokBuildValue as record } from '../nativeShape.js';
import {
  GROK_BUILD_IDLE_NOTIFICATION_BYTES, GROK_BUILD_IDLE_NOTIFICATION_LIMIT,
  GROK_BUILD_PROCESS_START_TIMEOUT_MS, GROK_BUILD_QUEUED_REQUEST_LIMIT, GROK_BUILD_REQUEST_TIMEOUT_MS, GROK_BUILD_TURN_QUEUE_LIMITS,
} from '../constants.js';
import { grokBuildInteractionToolKey } from '../nativeInteractions.js';
import { grokBuildRetainedBytes, type GrokBuildNativeRequest } from '../nativeRequests.js';
import { GROK_BUILD_SESSION_ID_PATTERN, GROK_BUILD_SESSION_INFO_METHOD } from '../sessionBranch.js';
import type { GrokBuildControlRuntime } from './runtime.js';
import { everySessionHeader, matchesSessionClaims, type SessionScope } from './sessionClaims.js';

// Grok omits the running row from entries. Its display fields can disprove
// idleness independently of the prompt ID checked with the session headers.
function queueReportsActivity(queue: Readonly<Record<string, unknown>>): boolean {
  return (queue.entries !== undefined && (!Array.isArray(queue.entries) || queue.entries.length !== 0))
    || queue.runningKind != null || queue.runningText != null || queue.runningCombinedTexts != null;
}

/** Startup reminders can produce a nonzero count. A change disqualifies the
 * probe or launch without changing which reservation the independent idle read owns. */
export function createGrokBuildTurnCountCheck() {
  let first: number | undefined;
  function agrees({ turns }: Readonly<Record<string, unknown>>) {
    if (turns === undefined) return true;
    if (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 0) return false;
    first ??= turns;
    return turns === first;
  }
  return (value: unknown) => everySessionHeader(value, agrees);
}

export function controlledGrokBuildAttestation(
  control: GrokBuildControlRuntime, response: Readonly<Record<string, unknown>>, authMode: GrokBuildAuthMode,
) {
  const phase = control.execution ? 'open' : 'discover';
  if (!matchesSessionClaims(response, { cwd: control.workingDirectory })) throw new ControlError('mismatch', phase);
  const meta = record(response._meta);
  const info = record(response.agentInfo);
  const close = record(record(response.agentCapabilities).sessionCapabilities).close;
  if (!close || typeof close !== 'object' || Array.isArray(close)) throw new ControlError('unsupported', phase);
  if (!Object.hasOwn(info, 'version') && !Object.hasOwn(meta, 'agentVersion')) throw new ControlError('incomplete', phase);
  if ((Object.hasOwn(info, 'version') && info.version !== control.version)
    || (Object.hasOwn(meta, 'agentVersion') && meta.agentVersion !== control.version)
    || !control.safe(control.version)) throw new ControlError('stale', phase);

  // Grok's headless ACP contract explicitly distinguishes a cached token from interactive grok.com.
  const mode = control.route === 'api-key' ? 'api_key' : 'harness_login';
  const id = mode === 'api_key' ? 'xai.api_key' : 'cached_token';
  const methods = (Array.isArray(response.authMethods) ? response.authMethods : []).map(record);
  const matches = methods.filter(method => method.id === id);
  if (authMode !== mode || matches.length !== 1 || matches[0]!.type === 'terminal'
    || record(matches[0]!._meta).external_provider === true
    || (meta.defaultAuthMethodId != null && meta.defaultAuthMethodId !== id)) throw new ControlError('denied', phase);
  return {
    ...(info.version === control.version && { agentInfoVersion: control.version }),
    authentication: { id, method: authMode },
  };
}

const ACCOUNT_LIMITS = { principalId: 512, email: 1024, teamId: 512, principalType: 128, organizationId: 1024 };

/** Grok returns account metadata directly. Retain it only in the instance's private identity check. */
export async function verifyGrokBuildAuth(
  client: AcpClient, control: GrokBuildControlRuntime, signal?: AbortSignal, timeoutMs = GROK_BUILD_REQUEST_TIMEOUT_MS,
) {
  const phase = control.execution ? control.canClose() ? 'send' : 'open' : 'discover';
  function check() {
    control.check();
    signal?.throwIfAborted();
  }
  check();
  let reply: AcpJsonValue;
  try {
    reply = await client.request(GROK_BUILD_AUTH_INFO_METHOD, {}, { timeoutMs, signal, onBeforeWrite: check });
  } catch {
    check();
    throw new ControlError('incomplete', phase);
  }
  check();
  const info = record(reply);
  const methodId = control.route === 'api-key' ? 'xai.api_key' : 'cached_token';
  if (info.methodId !== methodId || 'result' in info || 'error' in info) throw new ControlError('denied', phase);
  const identity: Record<string, string> = { methodId };
  for (const [field, limit] of Object.entries(ACCOUNT_LIMITS)) {
    const value = info[field];
    if (value == null) continue;
    // No qualified native result combines key funding with a principal or team.
    if (methodId === 'xai.api_key') throw new ControlError('mismatch', phase);
    if (typeof value !== 'string' || !value.length || value.length > limit || value.trim() !== value
      || /[\p{Cc}\p{Cf}]/u.test(value)) throw new ControlError('invalid', phase);
    identity[field] = value;
  }
  // An explicit API key is already bound to the instance. Cached logins need an observed principal.
  if (methodId === 'cached_token' && !identity.principalId && (!identity.email || !/^[^\s@]+@[^\s@]+$/u.test(identity.email))) {
    throw new ControlError('incomplete', phase);
  }
  control.account(Object.freeze(identity));
}

function agreesWithSession(value: Readonly<Record<string, unknown>>, id: unknown) {
  const meta = record(value._meta);
  return (value.sessionId === undefined || value.sessionId === id) && (meta.sessionId === undefined || meta.sessionId === id);
}

const IDLE_INFO_FIELDS = ['turnIndex', 'context', 'model', 'resolvedModelId', 'runningPromptId', 'heldPrompts'];

export function readGrokBuildIdleInfo(
  value: unknown, sessionId: string, cwd: string, identity: 'sessionIdentity' | 'reservationId',
): Readonly<Record<string, unknown>> {
  const response = record(value);
  const info = Object.hasOwn(response, 'result') ? record(response.result) : response;
  const scope: SessionScope = { cwd, sessionId, activity: 'idle' };
  if ((info !== response && IDLE_INFO_FIELDS.some(key => Object.hasOwn(response, key)))
    // Assignment requires positive queue evidence. Older reserved peers can omit the queue.
    || (identity === 'sessionIdentity' && info.heldPrompts == null)
    || !matchesSessionClaims(response, scope)
    || (info !== response && !matchesSessionClaims(info, scope))
    || info.sessionId !== sessionId || info.cwd !== cwd || info.turnIndex !== 0 || record(info.context).toolCallCount !== 0) {
    throw new ControlError('mismatch', 'open', identity);
  }
  return info;
}

/** A verified native session remains ours to close even when an earlier update disqualified its settings. */
export async function openControlledGrokBuildSession(
  input: InitializeGrokBuildAcpSessionInput, control: GrokBuildControlRuntime, recordResponse: (value: AcpJsonValue) => void,
) {
  const { reservationId, assignment, workingDirectory: cwd, execution, pairs } = control;
  const { boundary, client, signal } = input;
  const observer = execution?.observer;
  const phase = execution ? 'open' : 'discover';
  const identity = assignment ? 'sessionIdentity' : 'reservationId';
  const options: AcpRequestOptions = { signal, timeoutMs: input.requestTimeoutMs ?? GROK_BUILD_REQUEST_TIMEOUT_MS };
  const invalidId = assignment
    ? reservationId !== undefined || (execution && execution.selection.sessionIdentity !== 'provider-assigned')
    : !isGrokBuildReservationId(reservationId) || !control.safe(reservationId) || execution?.sessionId === reservationId
      || (execution && execution.selection.reservationId !== reservationId);
  if (invalidId || input.workspaceRoot !== cwd || input.providerThreadId !== null || input.branchSource
    || input.pluginDirs?.length || (execution && !input.onProviderThreadCreated)) {
    throw new ControlError('invalid', phase, identity);
  }
  control.check();
  const { modelId, reasoningEffort } = pairs.sessionChoices();
  if (assignment) await assignment.preflight(client, { ...options, onBeforeWrite: control.check });
  const meta = { ...(reservationId && { sessionId: reservationId }), ...(modelId && { modelId }),
    ...(reasoningEffort && { reasoningEffort }) };
  const response = await createAcpStandardSessionOperations(client).newSession({
    cwd, mcpServers: [], ...(Object.keys(meta).length && { _meta: meta }),
  }, {
    ...options,
    onBeforeWrite() {
      control.check();
      signal?.throwIfAborted();
      if (reservationId) {
        boundary.bindSession(reservationId, 'new');
        observer?.sent('reservationId', 'session/new._meta.sessionId', reservationId);
      }
      pairs.sent();
      control.pending();
    },
    onResponseReceived(reply) {
      boundary.acknowledgeNew?.();
      if (reply.kind !== 'result') return;
      // Bind the candidate synchronously before intake of any later frames.
      // Only an independent idle observation can authorize use or cleanup.
      if (assignment) {
        try { boundary.bindSession(assignment.identify(record(reply.result), execution?.sessionId, control.safe), 'new'); }
        catch { return control.invalidate(identity); }
      }
      const sessionId = control.nativeSessionId;
      if (record(reply.result).sessionId !== sessionId
        || !matchesSessionClaims(reply.result, { cwd, sessionId, activity: 'idle' })) return control.invalidate();
      try {
        pairs.created(reply.result);
        recordResponse(reply.result);
      } catch { control.invalidate(); }
    },
  });
  const sessionId = control.nativeSessionId;
  if (!sessionId || record(response).sessionId !== sessionId || !matchesSessionClaims(response, { cwd, sessionId })) {
    observer?.conflict(identity, 'session/new');
    throw new ControlError('mismatch', phase, identity);
  }
  const owned = () => {
    control.owned();
    observer?.bind({ sessionId });
    if (assignment) observer?.reported('sessionIdentity', GROK_BUILD_SESSIONS_LIST_METHOD, 'provider-assigned');
    else observer?.reported('reservationId', GROK_BUILD_SESSION_INFO_METHOD, sessionId);
  };
  let info: Readonly<Record<string, unknown>> | undefined;
  const envelope = await client.request(GROK_BUILD_SESSION_INFO_METHOD, { sessionId }, {
    ...options,
    onResponseReceived(reply) {
      if (reply.kind !== 'result') return;
      try { info = readGrokBuildIdleInfo(reply.result, sessionId, cwd, identity); }
      catch { return; }
      if (!assignment) owned();
    },
  });
  if (!info) {
    observer?.conflict(identity, GROK_BUILD_SESSION_INFO_METHOD);
    throw new ControlError('mismatch', phase, identity);
  }
  let resident: Readonly<Record<string, unknown>> | undefined;
  if (assignment) {
    try { resident = await assignment.corroborate(client, options, owned); }
    catch (error) {
      if (error instanceof ControlError && !control.canClose()) observer?.conflict(identity, GROK_BUILD_SESSIONS_LIST_METHOD);
      throw error;
    }
  }
  // Check both layers for contrary settings only after establishing cleanup ownership.
  control.check();
  await pairs.open(client, info, options, envelope, resident);
  control.check();
  signal?.throwIfAborted();
  boundary.markReady();
  input.onProviderThreadCreated?.(sessionId);
  return sessionId;
}

// ------------------------------------------------------------------------------------------------
//                Inbound traffic belongs to the reservation or its observed child tree.
// ------------------------------------------------------------------------------------------------

function hasSessionHeader(tag: unknown): boolean {
  return tag === 'session_info_update' || tag === 'config_option_update' || tag === 'current_mode_update'
    || tag === 'model_changed' || tag === 'available_commands_update';
}

/** Use the same outer and inner headers for ownership, activity, permissions and selection.
 * Tool and child payloads inside a primary envelope may have their own settings and cwd. */
export function readGrokBuildSessionHeaders(
  control: GrokBuildControlRuntime, method: string, params: Readonly<Record<string, unknown>>,
) {
  const headers: unknown[] = [params];
  if (method === GROK_BUILD_MODELS_LIST_METHOD || method === '_x.ai/models/update') {
    if (Object.hasOwn(params, 'result')) headers.push(params.result);
    // A catalog can be process-wide or name its session only inside a
    // wrapped header. Model rows never supply the scope of a refresh.
    if (headers.every(header => everySessionHeader(header, claim => !Object.hasOwn(claim, 'sessionId')))) return [];
  } else {
    if (params.sessionId !== control.nativeSessionId) return [];
    if (hasSessionHeader(record(params.update).sessionUpdate)) headers.push(params.update);
  }
  for (const header of headers) assertGrokBuildSessionScope(control, header);
  return headers;
}

/** A settings reply or notification can contradict the last complete idle read. */
export function assertGrokBuildSessionScope(control: GrokBuildControlRuntime, header: unknown) {
  const scope: SessionScope = {
    cwd: control.workingDirectory, sessionId: control.nativeSessionId,
    activity: control.sent() ? { promptId: control.execution?.observer.receipt().ids.turnId } : 'idle',
  };
  if (!matchesSessionClaims(header, scope)) {
    throw new ControlError('mismatch', !control.execution ? 'discover' : scope.activity === 'idle' ? 'send' : 'observe');
  }
}

export function createGrokBuildOwnershipGate(control: GrokBuildControlRuntime) {
  const parent = new Map<string, string>();
  const tools = new Map<string, 'background' | 'requested'>();
  let toolOverflow = false;
  const pendingTrust = new Set<GrokBuildNativeRequest>();
  let openingDeadline: number | undefined = performance.now() + GROK_BUILD_PROCESS_START_TIMEOUT_MS;
  let bytes = 0;
  let frames = 0;
  let trusts = 0;
  let acceptingTrust = true;
  let invalid = false;

  const reject = (code?: ControlReasonCode) => {
    if (!invalid) {
      invalid = true;
      control.invalidate(undefined, code);
      for (const request of pendingTrust) request.withdraw();
    }
    return false;
  };
  const known = (id: unknown) => typeof id === 'string' && (id === control.nativeSessionId || parent.has(id));
  const charge = (amount: number) => {
    bytes += amount;
    return ++frames <= GROK_BUILD_IDLE_NOTIFICATION_LIMIT && bytes <= GROK_BUILD_IDLE_NOTIFICATION_BYTES
      && (openingDeadline === undefined || performance.now() < openingDeadline);
  };

  // A background wake shares the reservation. Compare every explicit prompt claim before
  // the turn mapper chooses a display source or discards a background tool update.
  function otherPrompt(identity: ReturnType<typeof grokBuildPromptIdentity>, parentId?: unknown) {
    if (identity.id === undefined && parentId == null) return identity.conflict;
    const prompt = control.execution?.observer.receipt().ids.turnId;
    return identity.conflict || (identity.id !== undefined && identity.id !== prompt) || (parentId != null && parentId !== prompt);
  }

  // Either side can arrive first, including while an answer waits for its ACP write.
  // Keep just the private identity of background tools and primary requests. Eviction
  // would allow a known conflict to become an apparently new request.
  function trackTool(id: string, source: 'background' | 'requested' | 'update') {
    if (!control.nativeSessionId) return reject();
    const key = grokBuildInteractionToolKey(control.nativeSessionId, id);
    const previous = tools.get(key);
    // A sparse update or a later primary claim cannot reassign a background tool.
    if (source === 'update') return !toolOverflow && previous !== 'background';
    if (previous === source) return true;
    if (previous) {
      // Even after a conflicting request, later updates cannot publish this tool's output.
      tools.set(key, 'background');
      return reject();
    }
    if (tools.size >= GROK_BUILD_TURN_QUEUE_LIMITS.maximumItems) {
      // We cannot attribute subsequent updates once a background key cannot be retained.
      if (source === 'background') toolOverflow = true;
      return reject('incomplete');
    }
    tools.set(key, source);
    return true;
  }

  function notification(method: string, params: Readonly<Record<string, unknown>>, update: Readonly<Record<string, unknown>>) {
    const models = method === '_x.ai/models/update';
    const queue = method === GROK_BUILD_QUEUE_CHANGED_METHOD;
    const id = params.sessionId;
    const primary = id !== undefined && id === control.nativeSessionId;
    // A refused foreign frame must not swallow a later terminal or usage for the dispatched prompt.
    const catalogWithoutId = models && id === undefined;
    if ((invalid && !control.sent()) || (!known(id) && !catalogWithoutId)
      || !agreesWithSession(params, catalogWithoutId ? control.nativeSessionId : id) || !agreesWithSession(update, id)) return reject();
    const tag = update.sessionUpdate;
    if (!control.sent()) {
      if (acceptingTrust && !catalogWithoutId && (models || tag === 'model_changed' || tag === 'config_option_update' || tag === 'current_mode_update')) return reject();
      if (!charge(grokBuildRetainedBytes(params)) || (!models && !queue && !hasSessionHeader(tag))) return reject();
      if (queue && queueReportsActivity(params)) return reject();
    }
    // Validate the primary envelope before accepting any child relationships.
    if (models && !primary && id !== undefined) return false;
    if (models || primary) {
      try { control.pairs.update(method, params); } catch { return reject(); }
    }
    if (primary) {
      const interaction = tag === 'pending_interaction' || tag === 'interaction_resolved';
      if (interaction || tag === 'tool_call' || tag === 'tool_call_update') {
        const tool = interaction ? update.tool_call_id : update.toolCallId;
        const prompt = grokBuildPromptIdentity(params, update);
        if (otherPrompt(prompt)) {
          // Ordinary background work can coexist with a grant. Contradictory
          // claims invalidate the receipt even if they name a different tool.
          if (prompt.conflict) reject();
          if (typeof tool === 'string') trackTool(tool, 'background');
          // Native interaction notifications still reach the request withdrawal handler.
          return interaction;
        }
        if (!interaction && typeof tool === 'string') return trackTool(tool, 'update');
      }
    }
    if (tag === 'subagent_spawned' || tag === 'subagent_progress' || tag === 'subagent_finished') {
      const child = update.child_session_id ?? update.subagent_id;
      if (typeof id !== 'string' || typeof child !== 'string' || !GROK_BUILD_SESSION_ID_PATTERN.test(child)
        || child === control.nativeSessionId || (update.parent_session_id !== undefined && update.parent_session_id !== id)) return reject();
      // Grok emits the child lifecycle update on its parent's notification channel.
      // A nested agent runs its own prompt, independent of the reserved one.
      if (primary && otherPrompt(grokBuildPromptIdentity(params, update), update.parent_prompt_id)) return reject();
      if (tag === 'subagent_spawned') {
        if (update.parent_session_id !== id || (parent.has(child) ? parent.get(child) !== id : parent.size >= 1024)) return reject();
        parent.set(child, id);
      } else if (parent.get(child) !== id) return reject();
    } else if (primary && (method === '_x.ai/session/prompt_complete' || tag === 'turn_completed'
      || tag === 'agent_message_chunk' || tag === 'agent_thought_chunk' || tag === 'plan'
      || tag === 'response_completed' || tag === 'auto_compact_completed')) {
      // The turn router closes pending requests immediately on a terminal. Resolve
      // attribution here, before any terminal, output or usage can reach that router.
      const prompt = grokBuildPromptIdentity(params, update);
      if (prompt.conflict) return reject();
      if (tag !== 'turn_completed' && otherPrompt(prompt)) return false;
    }
    return true;
  }

  function admit(request: GrokBuildNativeRequest) {
    const { params, requestingSessionId } = request;
    const supplied = record(record(params.toolCall)._meta)['x.ai/requestingSessionId'];
    if (!known(params.sessionId) || !known(requestingSessionId) || !agreesWithSession(params, params.sessionId)
      || (supplied !== undefined && supplied !== requestingSessionId)
      || (params.sessionId !== control.nativeSessionId && params.sessionId !== requestingSessionId)) return reject();
    const primary = control.sent() && requestingSessionId === control.nativeSessionId;
    if (primary && otherPrompt(grokBuildPromptIdentity(params, record(params.toolCall)))) {
      if (request.toolCallId !== undefined) trackTool(request.toolCallId, 'background');
      return reject();
    }
    if (invalid) return false;
    if (primary && request.toolCallId !== undefined && !trackTool(request.toolCallId, 'requested')) return false;
    if (request.kind !== 'trust') return control.sent() || reject();
    if (requestingSessionId !== control.nativeSessionId || params.cwd !== control.workingDirectory
      || params.workspace !== control.workingDirectory) return reject();
    if (control.sent()) return true;
    if (!acceptingTrust || !control.execution || ++trusts > GROK_BUILD_QUEUED_REQUEST_LIMIT || !charge(request.retainedBytes)) return reject();
    try { control.check(); } catch { return reject(); }
    return true;
  }

  function openingTrust(request: GrokBuildNativeRequest): GrokBuildNativeRequest {
    pendingTrust.add(request);
    void request.delivery.then(delivered => {
      pendingTrust.delete(request);
      if (!delivered) reject();
    });
    return request;
  }

  // Both opening trust and later interactions can wait behind other ACP writes.
  // Check the lease again after the host callbacks, which can revoke or retire it.
  function canAnswer() {
    const active = () => !invalid && !!control.execution && (control.sent() ? control.canClose() : acceptingTrust);
    if (!active()) return false;
    try {
      control.check();
      return active();
    } catch (error) {
      return reject(error instanceof ControlError ? error.reason.code : 'unavailable');
    }
  }

  return {
    notification, admit, openingTrust, reject, canAnswer,
    acknowledged() {
      acceptingTrust = false;
      if (pendingTrust.size) reject();
    },
    // Trust closes at session/new. The opening deadline covers the remaining
    // idle and settings checks, while frame and byte limits last through dispatch.
    markReady() { openingDeadline = undefined; },
  };
}
