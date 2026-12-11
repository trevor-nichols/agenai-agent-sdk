// ------------------------------------------------------------------------------------------------
//                usageDelivery.ts - Where a turn's token usage is published among its events - Dependencies: usage
// ------------------------------------------------------------------------------------------------

import type { AgentTokenUsageDelivery } from '@agen-ai/agent-runtime';

import type { CodexMappedMessage } from '../mapperTypes.js';
import type { CodexTokenUsage } from '../usage.js';

/** Usage follows the turn start it accounts within and precedes the terminal that settles its coverage. */
export function createCodexTurnUsageDelivery(usage: CodexTokenUsage, delivery: () => AgentTokenUsageDelivery) {
  let started = false;
  let settled = false;
  return {
    deliver(mapped: CodexMappedMessage): CodexMappedMessage {
      if (!started && !mapped.events.some(({ event }) => event.type === 'turn.started')) return mapped;
      started = true;
      const terminal = mapped.events.findIndex(({ event }) => event.type === 'turn.completed');
      const completed = mapped.events[terminal]?.event;
      if (completed?.type === 'turn.completed') {
        settled = true;
        const outcome = completed.payload.outcome;
        usage.settle(outcome === 'completed' || outcome === 'canceled' ? outcome : 'failed');
      }
      const at = terminal < 0 ? mapped.events.length : terminal;
      const observed = usage.drain(delivery(), mapped.events.slice(0, at));
      if (observed.length === 0) return mapped;
      return { ...mapped, events: [...mapped.events.slice(0, at), ...observed, ...mapped.events.slice(at)] };
    },
    /** A native turn that ends without its terminal may have spent tokens no later total reports. */
    abandon(nativeTurnStarted: boolean): void {
      if (nativeTurnStarted && !settled) {
        settled = true;
        usage.settle('canceled');
      }
    },
  };
}
