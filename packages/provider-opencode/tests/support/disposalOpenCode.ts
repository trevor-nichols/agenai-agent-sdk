// ------------------------------------------------------------------------------------------------
//                disposalOpenCode.ts - The scripted OpenCode the disposal driver runs against: its servers, their stops and exits, its answers (reviews 30 A and 31 A)
// ------------------------------------------------------------------------------------------------

import type { OpenCodeServerLease, OpenCodeServerRegistry } from '../../src/node/serverRegistry.js';
import type { createOpenCodeRestoreReports } from '../../src/node/sessionClose.js';
import type { createOpenCodeSessionSettings } from '../../src/node/sessionSettings.js';
import type { OpenCodeRequest } from '../../src/node/transport/client.js';
import type { DisposalEvent, SessionPlan, StopFate } from './disposalModel.js';

const CATALOG = { agents: [{ id: 'build', label: 'Build' }, { id: 'triage', label: 'Triage' }], models: [],
  defaultModel: { ref: 'openai/sol', providerID: 'openai', id: 'sol', label: 'sol' } };
export const EFFECTIVE = { ...CATALOG, defaultAgent: 'build' } as never;
/** A catalog OpenCode's own agent went unread in: close cannot put back a session following it. */
export const UNREAD = CATALOG as never;
/** A request its server's exit left unanswered (`closeReach.ts`): close's job runs again on the next server it reaches. */
export class Gone extends Error {}

export interface Server {
  readonly id: number;
  readonly fate: StopFate;
  readonly lateExit: boolean;
  readonly exited: PromiseWithResolvers<void>;
  readonly open: Set<(error: Error) => void>;
  lease?: OpenCodeServerLease;
  running: boolean;
  /** Its stop returned before its exit, which comes at the next `exits`. */
  exiting: boolean;
  attempts: number;
  terminating?: Promise<void>;
}
export interface Attempt { open: boolean; readonly settled: PromiseWithResolvers<void>; readonly byDisposal: boolean }
export interface Session {
  readonly index: number;
  readonly plan: SessionPlan;
  readonly settings: ReturnType<typeof createOpenCodeSessionSettings>;
  readonly launched: Server[];
  server: Server;
  /** Servers whose event stream dropped: still answering, never reached again. */
  readonly retired: Set<Server>;
  stored: string | undefined;
  closing: boolean;
  reaching?: PromiseWithResolvers<Server>;
  reports?: ReturnType<typeof createOpenCodeRestoreReports>;
  restoring: boolean;
  answer?: Readonly<{ server: Server; resolve: () => void; reject: (error: Error) => void }>;
  /** The member's selection OpenCode has yet to answer. */
  selecting?: () => void;
  work?: Promise<void>;
  done: boolean;
  attempt?: Attempt;
}

/**
 * OpenCode as the driver scripts it: each server registered with `registry` as it is launched, failing a stop as its
 * fate says and exiting once stopped (or at `exits`); reads answered at once, the member's selection at `selected`, and
 * close's put-back held for the driver to settle. What it sees goes to `events`.
 */
export function createScriptedOpenCode(registry: OpenCodeServerRegistry, events: DisposalEvent[]) {
  const servers: Server[] = [];
  const exit = (server: Server) => {
    if (!server.running) return;
    server.running = false;
    events.push({ type: 'exit', server: server.id });
    for (const fail of server.open) fail(new Gone());
    server.exited.resolve();
  };
  const serve = (owner: string, fate: StopFate, lateExit = false): Server => {
    const server: Server = { id: servers.length, fate, lateExit, exited: Promise.withResolvers(), open: new Set(), running: true, exiting: false, attempts: 0 };
    servers.push(server);
    // As `nativeServer.ts`: a stop joins one in progress; a failed one may be tried again; one that succeeded is done.
    const stop = () => {
      if (!server.running || server.exiting) return Promise.resolve();
      return server.terminating ??= Promise.resolve().then(() => {
        server.attempts += 1;
        const failed = server.fate === 'always' || server.attempts <= server.fate;
        events.push({ type: 'stop', server: server.id, outcome: failed ? 'failed' : 'stopped' });
        if (failed) throw new Error('opencode_process_termination_failed');
        if (server.lateExit) server.exiting = true;
        else exit(server);
      }).finally(() => { server.terminating = undefined; });
    };
    try {
      server.lease = registry.register({ exited: server.exited.promise, stop });
    } catch (error) {
      // As `nativeServer.ts`: a server the sealed registry refuses is stopped by its starter, and its start fails.
      server.running = false;
      events.push({ type: 'refused', server: server.id, owner });
      throw error;
    }
    events.push({ type: 'launch', server: server.id, owner, fate });
    return server;
  };
  const release = (server: Server) => {
    events.push({ type: 'release', server: server.id });
    return server.lease!.stop();
  };

  /** OpenCode as a session's requests reach it: reads answered at once, the put-back as its fate says. */
  const client = (session: Session, server: Server, gone?: () => void) => Object.freeze({
    async request<T>(request: OpenCodeRequest): Promise<T | undefined> {
      if (!server.running) {
        gone?.();
        throw new Gone();
      }
      if (request.method === 'GET') {
        events.push({ type: 'read', server: server.id, session: session.index });
        return { data: { id: `ses_disposal_${session.index}`, ...(session.stored ? { agent: session.stored } : {}) } } as T;
      }
      request.dispatched?.();
      const value = String((request.body as { agent?: string }).agent);
      if (!session.closing && session.plan.pendingSelection) {
        // The member's selection, answered at `selected`: OpenCode applies it then.
        return new Promise<T | undefined>((resolve) => {
          session.selecting = () => {
            session.stored = value;
            events.push({ type: 'selected', session: session.index });
            resolve(undefined);
          };
        });
      }
      if (!session.closing) {
        session.stored = value;
        return undefined;
      }
      events.push({ type: 'write', server: server.id, session: session.index });
      return new Promise<T | undefined>((resolve, reject) => {
        const fail = (error: Error) => {
          server.open.delete(fail);
          gone?.();
          reject(error);
        };
        server.open.add(fail);
        session.answer = { server, resolve: () => { server.open.delete(fail); session.stored = value; resolve(undefined); },
          reject: (error) => { server.open.delete(fail); reject(error); } };
      });
    },
  });
  const exits = () => { for (const server of servers) if (server.exiting) exit(server); };
  return { servers, exit, serve, release, client, exits };
}
