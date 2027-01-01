// ------------------------------------------------------------------------------------------------
//                acpBoundary.ts - Grok session notifications and native requests, during and between turns
// ------------------------------------------------------------------------------------------------

import type {
  AcpExtensionRegistry,
  AcpNotificationHandler,
  AcpReverseRequestHandler,
} from '@agen-ai/acp-transport';

import { createGrokBuildOwnershipGate } from './controls/ownership.js';
import type { GrokBuildControlRuntime } from './controls/runtime.js';
import { createGrokBuildAcpExtensionRegistry, GROK_BUILD_QUEUE_CHANGED_METHOD } from './acpExtensions.js';
import {
  GROK_BUILD_IDLE_NOTIFICATION_BYTES,
  GROK_BUILD_IDLE_NOTIFICATION_LIMIT,
  GROK_BUILD_QUEUED_REQUEST_BYTES,
  GROK_BUILD_QUEUED_REQUEST_LIMIT,
} from './constants.js';
import {
  grokBuildModelState,
  grokBuildOptionId,
  nextGrokBuildObservationSequence,
  type GrokBuildEffectiveSettings,
  type GrokBuildModel,
} from './effectiveSettings.js';
import { parseGrokBuildNativeCommands, type GrokBuildNativeCommand } from './environment/native.js';
import { createGrokBuildNativeInteractions } from './nativeInteractions.js';
import { createGrokBuildSessionState, grokBuildConfigurationReport, type GrokBuildConfigurationReport,
  type GrokBuildSessionState, type GrokBuildModeObservation } from './sessionState.js';
export type { GrokBuildSessionState, GrokBuildModeObservation } from './sessionState.js';
import {
  createGrokBuildNativeRequestHandler,
  GROK_BUILD_NATIVE_REQUEST_METHODS,
  grokBuildRetainedBytes,
  type GrokBuildNativeRequest,
  type GrokBuildNativeRequestKind,
} from './nativeRequests.js';
import {
  createGrokBuildTurnRouter,
  type GrokBuildTurnNotification,
  type GrokBuildTurnRoute,
} from './turnRouter.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

type GrokBuildAcpBoundaryPhase = 'unbound' | 'new' | 'loading' | 'ready' | 'closed';

export interface GrokBuildAcpBoundary {
  readonly interactiveTrust?: boolean;
  readonly acknowledgeNew?: () => void;
  readonly commands: () => readonly GrokBuildNativeCommand[] | null;
  readonly extensions: AcpExtensionRegistry;
  readonly reverseRequestHandlers: Readonly<Record<string, AcpReverseRequestHandler>>;
  readonly notificationHandlers: Readonly<Record<string, AcpNotificationHandler>>;
  readonly bindSession: (sessionId: string | null, phase: 'new' | 'loading') => void;
  readonly markReady: () => void;
  readonly bindTurnRoute: (route: GrokBuildTurnRoute) => () => void;
  readonly sessionState: () => GrokBuildSessionState;
  readonly processModels: () => readonly GrokBuildModel[] | undefined;
  readonly recordModels: (models: readonly GrokBuildModel[] | undefined) => void;
  readonly recordConfiguration: (report: GrokBuildConfigurationReport, replace: boolean) => void;
  readonly modeObservation: () => GrokBuildModeObservation;
  readonly recordMode: (mode: string) => GrokBuildModeObservation;
  readonly heldRequests: () => number;
  /** Answers every request still waiting for a turn with Grok's own cancel. */
  readonly cancelHeldRequests: () => void;
  /** Closes the boundary and answers every unanswered request with Grok's cancel while Grok still reads. */
  readonly drain: (timeoutMs: number) => Promise<void>;
  readonly close: () => void;
}

export interface CreateGrokBuildAcpBoundaryInput {
  readonly control?: GrokBuildControlRuntime;
  readonly openingTrust?: import('./nativeRequests.js').GrokBuildNativeRequestSink;
  readonly onModels?: (settings: Pick<GrokBuildEffectiveSettings, 'currentModel' | 'models'>, observationSequence: number) => void;
}

interface HeldNotification {
  readonly notification: GrokBuildTurnNotification;
  readonly sessionUpdate: string;
  readonly bytes: number;
}

const SUBAGENT_UPDATES = new Set(['subagent_spawned', 'subagent_progress', 'subagent_finished']);
const HELD_UPDATES = new Set([...SUBAGENT_UPDATES, 'turn_completed']);

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

function isReplay(params: Readonly<Record<string, unknown>>, update: Readonly<Record<string, unknown>>): boolean {
  return record(params._meta).isReplay === true || record(update._meta).isReplay === true;
}

// ------------------------------------------------------------------------------------------------
//                Boundary
// ------------------------------------------------------------------------------------------------

export function createGrokBuildAcpBoundary(input: CreateGrokBuildAcpBoundaryInput = {}): GrokBuildAcpBoundary {
  const router = createGrokBuildTurnRouter();
  const gate = input.control && createGrokBuildOwnershipGate(input.control);
  const interactions = createGrokBuildNativeInteractions();
  let phase: GrokBuildAcpBoundaryPhase = 'unbound';
  let sessionId: string | null = null;
  let commands: readonly GrokBuildNativeCommand[] | null = null;
  const settings = createGrokBuildSessionState();
  let processModels: readonly GrokBuildModel[] | undefined;
  const recordModels = (models: readonly GrokBuildModel[] | undefined) => {
    if (models !== undefined) processModels = models;
  };
  let occurrences = 0;
  const live = new Set<GrokBuildNativeRequest>();
  const heldNotifications: HeldNotification[] = [];
  let heldNotificationBytes = 0;
  const heldRequests: GrokBuildNativeRequest[] = [];
  let heldRequestBytes = 0;
  const dropped = { usage: false, updates: 0 };

  const ours = (candidate: unknown) => typeof candidate === 'string'
    && (candidate === sessionId || (!gate && sessionId === null && phase === 'new'));

  /** Between turns only subagent status and usage of turns Grok runs itself are kept, within item and byte budgets. */
  const hold = (notification: GrokBuildTurnNotification, sessionUpdate: unknown) => {
    if (typeof sessionUpdate !== 'string' || !HELD_UPDATES.has(sessionUpdate)) return;
    const bytes = grokBuildRetainedBytes(notification.params);
    const full = () => heldNotifications.length >= GROK_BUILD_IDLE_NOTIFICATION_LIMIT
      || heldNotificationBytes + bytes > GROK_BUILD_IDLE_NOTIFICATION_BYTES;
    while (full()) {
      const progress = heldNotifications.findIndex((held) => held.sessionUpdate === 'subagent_progress');
      if (progress < 0) break;
      heldNotificationBytes -= heldNotifications.splice(progress, 1)[0]!.bytes;
    }
    if (full()) {
      if (sessionUpdate === 'turn_completed') dropped.usage = true;
      else if (sessionUpdate !== 'subagent_progress') dropped.updates += 1;
      return;
    }
    heldNotifications.push({ notification, sessionUpdate, bytes });
    heldNotificationBytes += bytes;
  };

  const notification: AcpNotificationHandler = ({ method, params }) => {
    if (phase === 'closed') return;
    const values = record(params);
    // Queue broadcasts are ownership evidence only. Never route their display text or queued inputs.
    if (method === GROK_BUILD_QUEUE_CHANGED_METHOD) {
      if (input.control?.assignment && sessionId === null) {
        gate?.reject();
      } else if (values.sessionId === input.control?.nativeSessionId) {
        if (sessionId === null || isReplay(values, {})) gate?.reject();
        else gate?.notification(method, values, {});
      }
      return;
    }
    const update = method === '_x.ai/session/prompt_complete' ? values : record(values.update);
    if (isReplay(values, update) || (gate && sessionId === null)) {
      gate?.reject();
      return;
    }
    if (gate && !gate.notification(method, values, update)) return;
    interactions.observe(values.sessionId, update);
    // A process serves one session tree; nested subagents report their children on their own session.
    const subagent = typeof update.sessionUpdate === 'string' && SUBAGENT_UPDATES.has(update.sessionUpdate);
    if (!ours(values.sessionId) && !subagent) return;
    switch (update.sessionUpdate) {
      case 'available_commands_update':
        try {
          commands = parseGrokBuildNativeCommands(update.availableCommands);
        } catch {
          commands = null;
        }
        return;
      case 'model_changed': {
        const model = grokBuildOptionId(update.model_id);
        const effort = grokBuildOptionId(update.reasoning_effort);
        settings.recordConfiguration({ ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) });
        return;
      }
      case 'config_option_update':
        settings.recordConfiguration(grokBuildConfigurationReport(update.configOptions), true);
        return;
      case 'current_mode_update': {
        const mode = grokBuildOptionId(update.currentModeId);
        if (mode !== undefined) settings.recordMode(mode);
        break;
      }
      default:
        break;
    }
    if (phase !== 'ready') return;
    const routed: GrokBuildTurnNotification = { method, params };
    const route = router.active();
    // An operation cannot report subagents; their statuses wait for the next turn like requests do.
    if (route && (route.acceptsRequests || !subagent)) route.onNotification(routed);
    else hold(routed, update.sessionUpdate);
  };

  const models: AcpNotificationHandler = ({ params }) => {
    if (phase === 'closed') return;
    const values = record(params);
    if (gate && !gate.notification('_x.ai/models/update', values, {})) return;
    const report = grokBuildModelState(params);
    recordModels(Array.isArray(values.availableModels) ? report.models : undefined);
    // A catalog refresh without a session does not identify that session's selected model.
    if (values.sessionId === sessionId && sessionId !== null && report.currentModel !== undefined) {
      settings.recordConfiguration({ model: report.currentModel });
    }
    input.onModels?.(report, nextGrokBuildObservationSequence());
  };

  const releaseHeld = (request: GrokBuildNativeRequest) => {
    const index = heldRequests.indexOf(request);
    if (index < 0) return;
    heldRequests.splice(index, 1);
    heldRequestBytes -= request.retainedBytes;
  };

  const intake = (request: GrokBuildNativeRequest) => {
    live.add(request);
    void request.written.finally(() => live.delete(request));
    if (phase === 'closed' || (gate && (phase === 'unbound' || !gate.admit(request)))) {
      if (phase === 'unbound') gate?.reject();
      request.cancel();
      return;
    }
    if (!interactions.admit(request)) {
      request.cancel();
      return;
    }
    if (gate && !input.control!.sent()) {
      if (phase !== 'new' || !input.openingTrust || request.kind !== 'trust' || !ours(request.requestingSessionId)) {
        gate.reject();
        request.cancel();
      } else {
        input.openingTrust(gate.openingTrust(request));
      }
      return;
    }
    const route = router.active();
    if (route?.acceptsRequests) {
      route.onRequest(request);
      return;
    }
    if (!gate && request.kind === 'trust' && input.openingTrust && ours(request.requestingSessionId)) {
      input.openingTrust(request);
      return;
    }
    if (heldRequests.length >= GROK_BUILD_QUEUED_REQUEST_LIMIT
      || heldRequestBytes + request.retainedBytes > GROK_BUILD_QUEUED_REQUEST_BYTES) {
      request.cancel();
      return;
    }
    heldRequests.push(request);
    heldRequestBytes += request.retainedBytes;
    request.signal.addEventListener('abort', () => releaseHeld(request), { once: true });
  };

  const acceptingReplies = () => phase !== 'closed';
  const authorize = gate && (() => acceptingReplies() && gate.canAnswer() && acceptingReplies());
  const reverseRequestHandlers = Object.freeze(Object.fromEntries(
    (Object.entries(GROK_BUILD_NATIVE_REQUEST_METHODS) as [GrokBuildNativeRequestKind, string][])
      .map(([kind, method]) => [method, createGrokBuildNativeRequestHandler(kind, intake, () => ++occurrences, authorize)]),
  ));

  const takeHeldRequests = () => {
    heldRequestBytes = 0;
    return heldRequests.splice(0);
  };

  const close = () => {
    phase = 'closed';
    router.close();
    heldNotifications.length = 0;
    heldNotificationBytes = 0;
    for (const request of takeHeldRequests()) request.cancel();
  };

  return Object.freeze<GrokBuildAcpBoundary>({
    ...(gate && { interactiveTrust: !!input.control?.execution && !!input.openingTrust, acknowledgeNew: gate.acknowledged }),
    commands: () => (phase === 'closed' ? null : commands),
    extensions: createGrokBuildAcpExtensionRegistry({ observeQueue: !!gate, observeRoster: !!input.control?.assignment }),
    reverseRequestHandlers,
    notificationHandlers: Object.freeze({
      ...(gate && { [GROK_BUILD_QUEUE_CHANGED_METHOD]: notification }),
      'session/update': notification,
      '_x.ai/session/update': notification,
      '_x.ai/session_notification': notification,
      '_x.ai/session/prompt_complete': notification,
      '_x.ai/models/update': models,
    }),
    bindSession(nextSessionId, nextPhase) {
      if (gate && (nextSessionId !== input.control?.nativeSessionId || nextPhase !== 'new')) {
        throw new Error('grok_build_acp_session_binding_invalid');
      }
      if (phase === 'unbound' || (phase === 'new' && sessionId === null && nextPhase === 'new')) {
        sessionId = nextSessionId;
        phase = nextPhase;
        return;
      }
      throw new Error('grok_build_acp_session_binding_invalid');
    },
    markReady() {
      if ((phase !== 'new' && phase !== 'loading') || sessionId === null) throw new Error('grok_build_acp_session_phase_invalid');
      gate?.markReady();
      phase = 'ready';
    },
    bindTurnRoute(route) {
      if (phase !== 'ready') throw new Error('grok_build_acp_session_not_ready');
      const unbind = router.bind(route);
      if (route.acceptsRequests) {
        if (dropped.usage || dropped.updates > 0) route.onIdleGap?.({ usage: dropped.usage, updates: dropped.updates });
        dropped.usage = false;
        dropped.updates = 0;
        for (const held of heldNotifications.splice(0)) route.onNotification(held.notification);
        heldNotificationBytes = 0;
        for (const request of takeHeldRequests()) {
          if (!request.settled()) route.onRequest(request);
        }
      }
      return unbind;
    },
    ...settings,
    processModels: () => processModels,
    recordModels,
    heldRequests: () => heldRequests.length,
    cancelHeldRequests() {
      for (const request of takeHeldRequests()) request.cancel();
    },
    async drain(timeoutMs) {
      close();
      for (const request of live) request.cancel();
      const answers = [...live].map((request) => request.written);
      if (answers.length === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(answers),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
      clearTimeout(timer);
    },
    close,
  });
}
