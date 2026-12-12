// ------------------------------------------------------------------------------------------------
//                serverRegistry.ts - The instance's one owner of every OpenCode server, from spawn or attach to its observed exit (item 7)
// ------------------------------------------------------------------------------------------------

import { createOpenCodeCleanupOwner, type OpenCodeCleanupOwner } from './cleanupOwner.js';
import { OpenCodeServerError } from './diagnostics.js';

/** A server as the registry holds it. */
export interface OpenCodeServerRecord {
  /** Settles once its exit is observed (an attached connection's release), whoever stopped it, or once it never started. */
  readonly exited: Promise<unknown>;
  /** Its own stop, with OpenCode's shutdown grace: it joins a stop in progress, and a failed one may be tried again. */
  readonly stop: () => Promise<void>;
}

/** What the server's owner (a session, a probe, a login) holds from the server's registration. */
export interface OpenCodeServerLease {
  /** The owner's stop: its hold ends, and the server's stop runs once every receipt kept on it settled. */
  readonly stop: () => Promise<void>;
  /** Keeps the server for `work` (a receipt OpenCode has yet to answer): neither a drain nor its owner stops it before `work` settled. */
  readonly keep: (work: Promise<unknown>) => void;
  /**
   * Owes `work` (a write OpenCode has yet to settle) to the instance: no drain ends before it settles, while the server
   * itself may stop, its release being no exit (`attachedServer.ts`).
   */
  readonly owe: (work: Promise<unknown>, operation?: string) => void;
}

export interface OpenCodeServerRegistry {
  /**
   * Owned from now until its exit is observed, whichever path stops it, and held for its owner until the owner's stop.
   * Refused once the registry is sealed (`opencode_instance_disposed`): its starter stops it again.
   */
  readonly register: (record: OpenCodeServerRecord) => OpenCodeServerLease;
  /** `work` (a close, an opening, a probe) may still register a server until it settles: no drain ends before then. */
  readonly acquiring: (work: Promise<unknown>) => void;
  /**
   * Stops every server registered, each on its own: at once, but one its owner holds once the owner's stop or `released`
   * (every close ended), whichever is first, and one kept for a receipt only once that settled; a failed stop is tried
   * again. A server registered meanwhile is included, and the drain ends only once nothing registered can still acquire
   * one and `owed` (the instance's other cleanup: its closes, logins and probes) settled. Then the seal: finding nothing
   * to acquire, stop or wait for, and nothing owed that failed, it ends admission in that same step. Owed work that failed
   * leaves admission open, a retry of it free to start a server; a drain whose stop failed every attempt rejects unsealed,
   * the server still registered, so a later drain tries it again. A drain is an attempt of the cleanup owner, joining a
   * drain in progress, and each server's stops, its owner's and every drain's, are attempts of its own owner.
   */
  readonly drain: (released?: Promise<unknown>, owed?: readonly Promise<unknown>[]) => Promise<void>;
  readonly size: () => number;
  /** The operations of the writes owed to it (`owe`) still unsettled: what disposal's return at its deadline names. */
  readonly owed: () => readonly string[];
}

/** How many times one drain stops a server whose stop failed. */
export const OPENCODE_SERVER_STOP_ATTEMPTS = 3;

interface Entry {
  held: boolean;
  readonly unheld: PromiseWithResolvers<void>;
  readonly kept: Set<Promise<unknown>>;
  /** Its owner's stop, once every receipt kept on it settled: one try. */
  readonly release: OpenCodeCleanupOwner;
  /** A drain's stop, joined by a later drain's: each try as `drainStop` says, tried again while it fails. */
  readonly drained: OpenCodeCleanupOwner;
}

/** One drain's run: the stop it started for each server, and how each that failed last failed. */
interface Run {
  readonly done: PromiseWithResolvers<void>;
  readonly stopping: Map<OpenCodeServerRecord, Promise<void>>;
  readonly failures: Map<OpenCodeServerRecord, unknown>;
  ended: number;
}

const settledOf = (work: Promise<unknown>) => work.then(() => undefined, () => undefined);

export function createOpenCodeServerRegistry(): OpenCodeServerRegistry {
  const records = new Map<OpenCodeServerRecord, Entry>();
  const acquirers = new Set<Promise<unknown>>();
  let sealed = false;
  let owing = false;
  let gate: Promise<void> | undefined;
  let run: Run | undefined;
  const named = new Map<Promise<unknown>, string>();
  /** A receipt kept on a server holds it for its owner too: its event stream lost, the request it waits on goes on. */
  const unkept = async (entry: Entry) => { while (entry.kept.size > 0) await Promise.all([...entry.kept]); };
  /**
   * One try of a drain's stop: if its owner holds it, once the owner's stop or `released`, then once every receipt kept on
   * it settled, and none once its exit was observed; it ends at its exit.
   */
  const drainStop = async (record: OpenCodeServerRecord, entry: Entry) => {
    if (entry.held && gate) await Promise.race([entry.unheld.promise, gate]);
    await unkept(entry);
    if (!records.has(record)) return;
    await record.stop();
    await record.exited.catch(() => undefined);
  };
  // Each server on its own, once a run, whatever another waits for.
  const stopOne = async (record: OpenCodeServerRecord, entry: Entry, failures: Run['failures']) => {
    try {
      await entry.drained.attempt();
    } catch (error) {
      failures.set(record, error);
    }
  };
  /**
   * Told of every registration, every acquirer settling and every stop ending: the run starts the stop of a server
   * registered while older stops wait (on a receipt, a hold) at once, and ends once nothing can still acquire one and
   * every stop it started ended. The seal is decided in that same step.
   */
  const look = () => {
    const current = run;
    if (!current) return;
    for (const [record, entry] of records) {
      if (current.stopping.has(record)) continue;
      current.stopping.set(record, stopOne(record, entry, current.failures).finally(() => {
        current.ended += 1;
        look();
      }));
    }
    if (acquirers.size > 0 || current.ended < current.stopping.size) return;
    run = undefined;
    sealed = records.size === 0 && !owing;
    if (records.size === 0) return current.done.resolve();
    current.done.reject(new AggregateError([...records.keys()].flatMap((record) => (current.failures.has(record) ? [current.failures.get(record)] : [])),
      'opencode_server_stop_failed'));
  };
  const acquiring = (work: Promise<unknown>) => {
    const settled = settledOf(work);
    acquirers.add(settled);
    void settled.then(() => {
      acquirers.delete(settled);
      look();
    });
  };
  const drainer = createOpenCodeCleanupOwner({
    join: 'work', retry: true,
    start: () => {
      owing = false;
      run = { done: Promise.withResolvers<void>(), stopping: new Map(), failures: new Map(), ended: 0 };
      const { promise } = run.done;
      look();
      return { done: promise };
    },
  });
  return Object.freeze<OpenCodeServerRegistry>({
    register(record) {
      if (sealed) throw new OpenCodeServerError('opencode_instance_disposed');
      const entry: Entry = {
        held: true, unheld: Promise.withResolvers<void>(), kept: new Set(),
        release: createOpenCodeCleanupOwner({ join: 'work', start: () => ({ done: record.stop() }) }),
        drained: createOpenCodeCleanupOwner({
          join: 'work', retry: true, attempts: OPENCODE_SERVER_STOP_ATTEMPTS,
          start: () => ({ done: drainStop(record, entry) }),
        }),
      };
      records.set(record, entry);
      const observed = () => { records.delete(record); };
      void record.exited.then(observed, observed);
      look();
      return Object.freeze<OpenCodeServerLease>({
        async stop() {
          entry.held = false;
          entry.unheld.resolve();
          await unkept(entry);
          return entry.release.attempt();
        },
        keep(work) {
          const settled = settledOf(work);
          entry.kept.add(settled);
          void settled.then(() => entry.kept.delete(settled));
        },
        owe(work, operation) {
          acquiring(work);
          if (operation === undefined) return;
          named.set(work, operation);
          void settledOf(work).then(() => named.delete(work));
        },
      });
    },
    acquiring,
    drain(released, owed = []) {
      gate = released && settledOf(released);
      // Told before the acquirer it also is settles, so the seal's check sees it.
      for (const work of owed) {
        work.catch(() => { owing = true; });
        acquiring(work);
      }
      return drainer.attempt();
    },
    size: () => records.size,
    owed: () => [...named.values()],
  });
}
