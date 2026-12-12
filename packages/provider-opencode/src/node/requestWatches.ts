// ------------------------------------------------------------------------------------------------
//                requestWatches.ts - What happens to a request while a reply to it is in flight (D49) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';
import { openCodeExecutionEnd } from './ingressLedger.js';

interface Watched {
  readonly sessionId: string;
  readonly echo: (event: OpenCodeEvent) => boolean;
  /** OpenCode announced it applied exactly this reply; whatever follows came after it. */
  echoed: boolean;
  retired: boolean;
}

/** One watch per request; the router reports what it admits and when its stream fails. */
export function createOpenCodeRequestWatches() {
  const watches = new Map<string, Watched>();
  const retire = (watched: Watched) => { if (!watched.echoed) watched.retired = true; };
  return Object.freeze({
    observe(event: OpenCodeEvent, sessionId: string, settledId: string | undefined): void {
      const watched = settledId ? watches.get(settledId) : undefined;
      if (watched && !watched.echoed) {
        if (watched.echo(event)) watched.echoed = true;
        else watched.retired = true;
      }
      if (openCodeExecutionEnd(event)) {
        for (const candidate of watches.values()) if (candidate.sessionId === sessionId) retire(candidate);
      }
    },
    fail(): void {
      for (const watched of watches.values()) retire(watched);
    },
    /** `retired` from the start when OpenCode had already retired the request as the reply was sent. */
    watch(request: Readonly<{ sessionId: string; nativeId: string }>, echo: (event: OpenCodeEvent) => boolean, retired: boolean): () => boolean {
      const watched: Watched = { sessionId: request.sessionId, echo, echoed: false, retired };
      watches.set(request.nativeId, watched);
      return () => {
        if (watches.get(request.nativeId) === watched) watches.delete(request.nativeId);
        return watched.retired;
      };
    },
  });
}
