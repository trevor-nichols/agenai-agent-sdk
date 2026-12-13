// ------------------------------------------------------------------------------------------------
//                eventRouter.ts - OpenCode session-tree events through one connection ingress queue
// ------------------------------------------------------------------------------------------------

import { createOpenCodeAncestry, type OpenCodePlacement } from './ancestry.js';
import { OPENCODE_HELD_OUTPUT_BYTES, OPENCODE_HELD_OUTPUT_ITEMS, OPENCODE_INGRESS_LIMITS, OPENCODE_SESSION_TREE_LIMIT } from './constants.js';
import { isOpenCodeInstanceNotice } from './events/notices.js';
import { openCodeEventBytes, type OpenCodeEvent, type OpenCodeEventSink } from './events/stream.js';
import { nativeId, nativeSessionIdOf } from './events/types.js';
import { createOpenCodeEventSessions } from './eventSessions.js';
import { createOpenCodeHeldReader } from './heldReader.js';
import { createOpenCodeIngressLedger, openCodeExecutionEnd, type OpenCodeIngressLedger } from './ingressLedger.js';
import { createOpenCodeIngressQueue, type OpenCodeIngressLimits } from './ingressQueue.js';
import type { OpenCodeNative } from './raw.js';
import { openCodeRequestEnding, openCodeRequestFate, type OpenCodeSessionPlacement } from './requestAttribution.js';
import {
  createOpenCodeRequestLedger,
  openCodeAskedRequest,
  openCodeSettledRequestId,
  type OpenCodeOpenRequest,
  type OpenCodeRequestLedger,
} from './requestLedger.js';
import { createOpenCodeRequestWatches } from './requestWatches.js';

/** The credential routes each of OpenCode's change notices asks the provider to read again; a saved account can change with any of four. */
const REFRESHED_ROUTES: ReadonlyMap<string, readonly OpenCodeCredentialRoute[]> = new Map([['integration.updated', ['/api/integration', '/api/credential']],
  ['config.updated', ['/api/config']], ['provider.updated', ['/api/provider', '/api/credential']], ['credential.updated', ['/api/credential']],
  ['credential.switched', ['/api/credential']]]);

/** What the consumer observes once a refresh of the credential set finished: published fields may need a late notice. */
export const OPENCODE_CREDENTIALS_REFRESHED: unique symbol = Symbol('opencode.credentials.refreshed');
/** A read that teaches the set did not finish (failed, refused, or late): the turn says so in a warning. */
export const OPENCODE_CREDENTIALS_UNFINISHED: unique symbol = Symbol('opencode.credentials.unfinished');
/** An encrypted key's passphrases are being tried: what OpenCode prints decrypted meanwhile may show, and the turn says so. */
export const OPENCODE_KEYS_PENDING_SIGNAL: unique symbol = Symbol('opencode.credentials.keys_pending');

/**
 * A route whose answer teaches the credential set (`nativeServer.ts`): the providers OpenCode can use decide whether the
 * cloud stores' derived tokens are untraced; the saved accounts give their key material.
 */
export type OpenCodeCredentialRoute = '/api/integration' | '/api/config' | '/api/provider' | '/api/credential';

export type { OpenCodeOpenRequest } from './requestLedger.js';

export type OpenCodeConsumerItem =
  | Readonly<{ kind: 'event'; event: OpenCodeEvent }>
  /** Something the provider itself did that the consumer must observe in order. */
  | Readonly<{ kind: 'signal'; signal: unknown }>
  | Readonly<{ kind: 'failed'; error: Error }>;

export interface OpenCodeEventConsumer {
  readonly next: (signal?: AbortSignal) => Promise<OpenCodeConsumerItem>;
  readonly drain: () => AsyncIterable<OpenCodeConsumerItem>;
  /** Yields at the frame bound when the selective reader cannot make room. */
  readonly nextWhileReadable: (signal?: AbortSignal) => Promise<OpenCodeConsumerItem | undefined>;
  readonly signal: (value: unknown) => void;
  readonly detach: () => void;
}

/** What OpenCode reports about a session below the bound one. */
export interface OpenCodeDescendant {
  readonly parentId: string;
  readonly title?: OpenCodeNative;
  readonly tokens?: OpenCodeNative;
}

export interface OpenCodeEventRouter {
  readonly bindRoot: (sessionId: string, directory?: string) => void;
  readonly restore: (sessionId: string, descendant: OpenCodeDescendant) => boolean;
  readonly onEvent: OpenCodeEventSink;
  readonly fail: (error: Error) => void;
  readonly isInTree: (sessionId: string) => boolean;
  readonly descendant: (sessionId: string) => OpenCodeDescendant | undefined;
  /** Attaches the sole reader to the existing connection queue. */
  readonly attach: (accepts?: (event: OpenCodeEvent) => boolean) => OpenCodeEventConsumer;
  readonly backpressure: () => AbortSignal;
  readonly ledger: OpenCodeRequestLedger;
  readonly ingress: OpenCodeIngressLedger;
  readonly openRequests: () => readonly OpenCodeOpenRequest[];
  readonly treeSessions: () => readonly string[];
  readonly resolveAncestry: () => Promise<boolean>;
  readonly close: () => void;
  readonly watch: (request: Readonly<{ sessionId: string; nativeId: string }>, echo: (event: OpenCodeEvent) => boolean) => () => boolean;
  /** Something the provider observed, for the reader of the output not yet mapped: ahead of it, held or queued; `reading`, only a reader attached now. */
  readonly notice: (value: unknown, reading?: boolean) => void;
  /** Output waits for a credential read now, and with it whatever a reader would do next. */
  readonly holding: () => boolean;
}

/** Sessions outside the tree whose placement is remembered. */
const PLACED_LIMIT = 1_024;
const LOOKUP_DEPTH = 16;

/**
 * Records executions, inbox evidence and native request eligibility at arrival, independently of publication.
 * All events then share the same FIFO, with an unresolved session holding the positions of its own events.
 */
export function createOpenCodeEventRouter(input: {
  readonly observe: (event: OpenCodeEvent, sessionId: string) => void;
  readonly server?: 'spawned' | 'attached';
  readonly lookup: (sessionId: string) => Promise<OpenCodeDescendant | undefined>;
  readonly onDescendant?: (sessionId: string, descendant: OpenCodeDescendant) => void;
  readonly ingressLimits?: OpenCodeIngressLimits;
  /**
   * OpenCode changed its integration catalog (`integration.updated`), reloaded its configuration (`config.updated`),
   * changed the providers it can use (`provider.updated`) or its saved accounts (`credential.updated`,
   * `credential.switched`): reads those routes again, so the credential set learns what they name, substitute, select or hold.
   */
  readonly refreshRoute?: (route: OpenCodeCredentialRoute) => Promise<void>;
  /**
   * Settles once the credential set is no longer being learned or refreshed (bounded by the guard): the consumer maps
   * what OpenCode sent meanwhile only then, so its text meets the set that knows it. What arrival records does not wait.
   */
  readonly refreshed?: () => Promise<void> | undefined;
  /** Output held for a refresh reached its bound: the wait ends now, as at its time bound. */
  readonly overflowed?: () => void;
}): OpenCodeEventRouter {
  let root: string | undefined;
  let directory: string | undefined;
  const bound = Promise.withResolvers<void>();
  const spawned = input.server !== 'attached';
  const parents = new Map<string, OpenCodeDescendant>();
  const placed = new Map<string, OpenCodeSessionPlacement>();
  const surfaced = new Set<string>();
  const sessions = createOpenCodeEventSessions();
  const ledger = createOpenCodeRequestLedger();
  const ingress = createOpenCodeIngressLedger({ onEnded: (sessionId) => ledger.retireSession(sessionId) });
  const watches = createOpenCodeRequestWatches();
  const limits: OpenCodeIngressLimits = input.ingressLimits ?? OPENCODE_INGRESS_LIMITS;
  const queue = createOpenCodeIngressQueue<OpenCodeConsumerItem>(limits);
  const ancestry = createOpenCodeAncestry({ locate, place });
  let consumer: object | undefined;
  let reader: ReturnType<typeof createOpenCodeHeldReader<OpenCodeConsumerItem>> | undefined;
  let failure: Error | undefined;
  let closed = false;

  const isInTree = (sessionId: string) => sessionId === root || parents.has(sessionId);
  const placementOf = (sessionId: string): OpenCodeSessionPlacement => (isInTree(sessionId) ? 'tree' : placed.get(sessionId) ?? 'unknown');

  function place(sessionId: string, decision: Exclude<OpenCodeSessionPlacement, 'unknown'>): void {
    const prior = placed.get(sessionId);
    placed.delete(sessionId);
    if (decision !== 'tree') {
      if (placed.size >= PLACED_LIMIT) placed.delete(placed.keys().next().value!);
      placed.set(sessionId, decision);
    }
    if (prior !== 'released' && openCodeRequestFate(decision, spawned) === 'owner') ledger.retireSession(sessionId);
  }

  function addDescendant(sessionId: string, descendant: OpenCodeDescendant): boolean {
    if (isInTree(sessionId) || !isInTree(descendant.parentId) || parents.size >= OPENCODE_SESSION_TREE_LIMIT) return false;
    parents.set(sessionId, descendant);
    input.onDescendant?.(sessionId, descendant);
    ancestry.place(sessionId, 'tree');
    return true;
  }

  function follow(sessionId: string, descendant: OpenCodeDescendant): void {
    const parent = placementOf(descendant.parentId);
    if (parent === 'tree' && !addDescendant(sessionId, descendant) && !isInTree(sessionId)) ancestry.place(sessionId, 'ours');
    else if (parent === 'ours' || parent === 'other') ancestry.place(sessionId, parent);
  }

  async function locate(sessionId: string): Promise<OpenCodePlacement> {
    const chain: (readonly [string, OpenCodeDescendant])[] = [];
    for (let current = sessionId, depth = 0; depth < LOOKUP_DEPTH; depth += 1) {
      let found: OpenCodeDescendant | undefined;
      try {
        found = await input.lookup(current);
      } catch {
        return 'unknown';
      }
      if (isInTree(sessionId)) return 'tree';
      if (!found) return 'other';
      const parent = placementOf(found.parentId);
      if (parent === 'ours' || parent === 'other') return parent;
      chain.unshift([current, found]);
      if (parent === 'tree') {
        for (const [id, descendant] of chain) addDescendant(id, descendant);
        return isInTree(sessionId) ? 'tree' : 'ours';
      }
      current = found.parentId;
    }
    return 'unknown';
  }

  function route(event: OpenCodeEvent, sessionId: string, placement: OpenCodeSessionPlacement): OpenCodeConsumerItem | undefined {
    if (placement === 'tree') return { kind: 'event', event };
    if (openCodeAskedRequest(event) && openCodeRequestFate(placement, spawned) === 'surface') surfaced.add(sessionId);
    else if (!surfaced.has(sessionId) || !openCodeRequestEnding(event)) return undefined;
    if (openCodeExecutionEnd(event)) surfaced.delete(sessionId);
    return { kind: 'event', event };
  }

  function sessionStep(event: OpenCodeEvent, sessionId: string) {
    if (event.type === 'session.created') {
      const parentId = nativeId(event.data.parentID);
      if (parentId) follow(sessionId, { parentId, title: event.data.title });
    }
    const placement = placementOf(sessionId);
    if (placement !== 'unknown') return () => route(event, sessionId, placement);
    const pending = ancestry.wait(sessionId);
    return () => pending.then((decision) => route(event, sessionId, decision));
  }

  return Object.freeze<OpenCodeEventRouter>({
    bindRoot(sessionId, locatedDirectory) {
      if (root !== undefined && root !== sessionId) throw new Error('opencode_event_router_root_mismatch');
      root = sessionId;
      directory = locatedDirectory;
      bound.resolve();
    },
    restore: addDescendant,
    onEvent(event) {
      if (closed || failure) return;
      const sessionId = sessions.of(event);
      if (!sessionId) {
        const notice = (): OpenCodeConsumerItem | undefined => isOpenCodeInstanceNotice(event, spawned, directory) ? { kind: 'event', event } : undefined;
        const routes = REFRESHED_ROUTES.get(event.type);
        // The reads start at arrival. Publication waits for them (bounded); the events behind them are processed meanwhile,
        // and the consumer is told once they finished, whatever arrives after.
        const refresh = input.refreshRoute;
        if (routes && refresh) {
          void Promise.all(routes.map((route) => refresh(route))).then(() => {
            if (!closed && !failure) void queue.write(() => ({ kind: 'signal', signal: OPENCODE_CREDENTIALS_REFRESHED }));
          });
        }
        return queue.write(notice);
      }
      if (sessions.replayed(event)) return;
      if (sessionId === root && event.location) directory = event.location.directory;
      const placement = placementOf(sessionId);
      ingress.observe(event, sessionId);
      const request = openCodeAskedRequest(event);
      if (request && openCodeRequestFate(placement, spawned) !== 'owner') ledger.record(request);
      const settled = openCodeSettledRequestId(event);
      if (settled) ledger.settled(settled);
      watches.observe(event, sessionId, settled);
      if (root !== undefined) return queue.write(sessionStep(event, sessionId));
      const step = bound.promise.then(() => sessionStep(event, sessionId));
      return queue.write(() => step.then((run) => run()));
    },
    fail(error) {
      if (failure || closed) return;
      failure = error;
      ingress.blind();
      watches.fail();
      ancestry.stop();
      queue.notify(() => ({ kind: 'failed', error }));
    },
    isInTree,
    descendant: (sessionId) => parents.get(sessionId),
    attach(accepts) {
      if (consumer) throw new Error('opencode_event_consumer_active');
      const owned = queue.attach(accepts ? (item) => item.kind !== 'event' || accepts(item.event) : undefined);
      consumer = owned;
      const observed = <T extends OpenCodeConsumerItem | undefined>(item: T): T => {
        if (item?.kind === 'event') {
          const sessionId = nativeSessionIdOf(item.event);
          if (sessionId && isInTree(sessionId)) input.observe(item.event, sessionId);
        }
        return item;
      };
      const reading = createOpenCodeHeldReader({ reader: owned, observed, limit: limits.maximumHeldItems ?? OPENCODE_HELD_OUTPUT_ITEMS,
        byteLimit: limits.maximumHeldBytes ?? OPENCODE_HELD_OUTPUT_BYTES, size: (item) => (item.kind === 'event' ? openCodeEventBytes(item.event) : 0),
        ...(input.refreshed ? { refreshed: input.refreshed } : {}), ...(input.overflowed ? { overflowed: input.overflowed } : {}) });
      reader = reading;
      return Object.freeze({
        next: reading.next,
        nextWhileReadable: reading.nextWhileReadable,
        drain: reading.drain,
        signal(value: unknown) {
          if (consumer === owned && !closed && !failure) {
            queue.notify(() => consumer === owned ? { kind: 'signal', signal: value } : undefined);
          }
        },
        detach() {
          if (consumer === owned) {
            consumer = undefined;
            reader = undefined;
            owned.detach();
            // What OpenCode sent that this reader held and never mapped goes to the next reader first, in order, with the
            // provider's own notices; a signal addressed to this reader was its own.
            queue.restore(reading.release().filter((item) => item.kind !== 'signal' || typeof item.signal === 'symbol'));
          }
        },
      });
    },
    backpressure: queue.backpressure,
    ledger,
    ingress,
    openRequests: ledger.requests,
    treeSessions: () => [...(root === undefined ? [] : [root]), ...parents.keys()],
    resolveAncestry: ancestry.resolve,
    close() {
      closed = true;
      ancestry.stop();
      ingress.blind();
      watches.fail();
    },
    watch: (request, echo) => watches.watch(request, echo, closed || failure !== undefined || !ledger.holds(request.nativeId)),
    holding: () => input.refreshed?.() !== undefined,
    notice(value, reading = false) {
      if (closed || failure || (reading && !reader)) return;
      // About output not yet mapped, whether a reader holds it or it is still queued (a turn whose publication waited for
      // the same read): it comes before that output, in the turn that output belongs to.
      if (reader?.precede({ kind: 'signal', signal: value })) return;
      queue.notifyAhead(() => ({ kind: 'signal', signal: value }));
    },
  });
}
