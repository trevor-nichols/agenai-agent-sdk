// ------------------------------------------------------------------------------------------------
//                turnRouter.ts - Live Grok session notifications and native requests to one turn
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from '@agen-ai/acp-transport';

import type { GrokBuildNativeRequest } from './nativeRequests.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface GrokBuildTurnNotification {
  readonly method: string;
  readonly params: AcpJsonValue | undefined;
}

/** What the idle buffer could not keep since the last turn: usage of turns Grok ran itself, subagent statuses. */
export interface GrokBuildIdleGap {
  readonly usage: boolean;
  readonly updates: number;
}

export interface GrokBuildTurnRoute {
  readonly turnId: string;
  readonly onNotification: (notification: GrokBuildTurnNotification) => void;
  readonly onRequest: (request: GrokBuildNativeRequest) => void;
  readonly onIdleGap?: (gap: GrokBuildIdleGap) => void;
  /** A session operation cannot open requests; they wait for the next turn instead. */
  readonly acceptsRequests: boolean;
}

export interface GrokBuildTurnRouter {
  readonly bind: (route: GrokBuildTurnRoute) => () => void;
  readonly active: () => GrokBuildTurnRoute | null;
  readonly close: () => void;
}

export class GrokBuildTurnRouterError extends Error {
  constructor(readonly reasonCode: string) {
    super('The Grok Build live turn router rejected the operation.');
    this.name = 'GrokBuildTurnRouterError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Router
// ------------------------------------------------------------------------------------------------

export function createGrokBuildTurnRouter(): GrokBuildTurnRouter {
  let active: GrokBuildTurnRoute | null = null;
  let closed = false;
  return Object.freeze({
    bind(route: GrokBuildTurnRoute) {
      if (closed) throw new GrokBuildTurnRouterError('grok_build_turn_router_closed');
      if (active) throw new GrokBuildTurnRouterError('grok_build_turn_route_conflict');
      active = route;
      return () => {
        if (active === route) active = null;
      };
    },
    active: () => (closed ? null : active),
    close() {
      closed = true;
      active = null;
    },
  });
}
