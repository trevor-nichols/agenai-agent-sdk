// ------------------------------------------------------------------------------------------------
//                sessionModelCodex.ts - Codex as the session model sees it: one native thread, its processes, every frame received and each answer scheduled - Dependencies: testing
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerOutboundMessage, CodexJsonObject, CodexJsonRpcId } from '../../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../../src/testing/index.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './turnPlanCodex.js';

export const MODEL_THREAD = 'thread-in-model';
/**
 * What Codex does with a request: answers it, refuses it, never answers, having applied it or not, exits on it, loses
 * its output stream on it, answering nothing more while its process runs on, receives it while its write fails and
 * answers it all the same, or answers it and exits at once, the answer and the exit arriving together.
 */
export type Answer = 'accepted' | 'refused' | 'lost-applied' | 'lost-dropped' | 'exit' | 'stream-lost' | 'write-error' | 'burst';
/** How Codex meets an interrupt of a running turn. */
export type Interrupt = 'answer-then-end' | 'end-then-answer' | 'end-only' | 'never';
export interface NativeThread { readonly approval: string; readonly mode: string; readonly access: string }
export const FOUND: NativeThread = Object.freeze({ approval: 'on-request', mode: 'default', access: ':read-only' });
/** The requests whose parameters can change what the thread holds. */
export const SETTING_METHODS = new Set(['thread/resume', 'turn/start', 'thread/settings/update']);

export type WorldEvent = Readonly<{ seq: number; at: number; generation: number }> & (
  | Readonly<{ kind: 'received'; id?: CodexJsonRpcId; method: string; params: CodexJsonObject; running: string | null; thread: NativeThread }>
  | Readonly<{ kind: 'answered'; id: CodexJsonRpcId; refused: boolean }>
  | Readonly<{ kind: 'lost'; id: CodexJsonRpcId; applied: boolean }>
  | Readonly<{ kind: 'turn'; turnId: string; ended: boolean }>
  | Readonly<{ kind: 'exited' }>
  /** The provider ended the process's input: it is being shut down. */
  | Readonly<{ kind: 'stopping' }>
  /** What the provider reported to `onDiagnostic`, in order with what Codex saw (generation 0). */
  | Readonly<{ kind: 'report'; reason: string }>
  /** The application's session home `lease` (generation 0): acquired, or a release attempt that succeeded or failed. */
  | Readonly<{ kind: 'home'; lease: number; event: 'acquired' | 'released' | 'release_failed' }>
);
export type Received = Extract<WorldEvent, { kind: 'received' }>;
/** An event as recorded, before the log stamps its order and time; each kind keeps its own fields. */
type Unstamped<Event = WorldEvent> = Event extends WorldEvent ? Omit<Event, 'seq' | 'at'> : never;
interface Held { readonly frame: Received; readonly release: (answer: Answer) => void }
type Codex = ReturnType<typeof createScriptedCodexProcess>;

const SANDBOX_POLICY: Readonly<Record<string, string>> = { readOnly: ':read-only', dangerFullAccess: 'danger-full-access', workspaceWrite: 'workspace-write' };
const SANDBOX_TYPE: Readonly<Record<string, string>> = { ':read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite' };

/** The permission a request's parameters give the thread, if any: a profile, a sandbox mode or a sandbox policy. */
export function accessOf(params: CodexJsonObject): string | undefined {
  if (typeof params.permissions === 'string') return params.permissions;
  if (typeof params.sandbox === 'string') return params.sandbox === 'read-only' ? ':read-only' : params.sandbox;
  const policy = params.sandboxPolicy as { type?: unknown } | undefined;
  return typeof policy?.type === 'string' ? SANDBOX_POLICY[policy.type] ?? policy.type : undefined;
}

export function createModelCodex() {
  const log: WorldEvent[] = [];
  const held: Held[] = [];
  /** Each process, the signals the provider sent it, and whether its input ended. */
  const processes: { codex: Codex; exited: boolean; signals: NodeJS.Signals[]; inputEnded: boolean; obey?: () => void }[] = [];
  let thread: NativeThread = FOUND;
  /** The native turn running, and the compaction item it carries when it is a compaction's. */
  let running: { id: string; generation: number; item?: string } | null = null;
  let turns = 0;
  const world = {
    log, held, processes,
    /** Before the action: false. Holds the answer to each frame it matches for the schedule to release. */
    hold: (_frame: Received): boolean => false,
    /** Whether the write of a held frame fails once Codex received it: Codex runs on and answers it as released. */
    writeFails: (_frame: Received): boolean => false,
    /** Settles as Codex first holds a frame, one microtask after it arrived. */
    holding: Promise.withResolvers<void>(),
    turnsRun: false,
    interrupt: 'answer-then-end' as Interrupt,
    /** Each frame received once the close began is answered this much later. */
    delayAfterClose: 0,
    closedAt: undefined as number | undefined,
    exitAtModes: false,
    /** Codex warns on the thread before it starts a compaction's turn. */
    warnBeforeCompaction: false,
    thread: () => thread,
    running: () => live()?.id ?? null,
    startedTurns: new Set<string>(),
    spawn,
    /** From now the process ignores the end of its input and SIGTERM, as a hung Codex does: only SIGKILL ends it. */
    stubborn(generation: number) {
      processes[generation - 1]!.obey ??= processes[generation - 1]!.codex.ignoreShutdown();
    },
    /** The process exits `ms` after its input ends: the provider's stop returns its signal before the exit. */
    slowExit(generation: number, ms: number) {
      const { codex } = processes[generation - 1]!;
      codex.ignoreShutdown();
      codex.process.stdin.once('finish', () => setTimeout(() => { if (!gone(generation)) exit(generation); }, ms));
    },
    /** Records a report the provider made, beside what Codex saw. */
    home(lease: number, event: 'acquired' | 'released' | 'release_failed') {
      record({ kind: 'home', generation: 0, lease, event });
    },
    report(reason: string) {
      record({ kind: 'report', generation: 0, reason });
    },
  };
  const gone = (generation: number) => processes[generation - 1]!.exited || processes[generation - 1]!.codex.killed();
  /** A native turn runs only while its process does. */
  const live = () => (running && !gone(running.generation) ? running : null);
  const record = (event: Unstamped) => log.push({ ...event, seq: log.length, at: performance.now() } as WorldEvent);
  const apply = (params: CodexJsonObject) => {
    const mode = (params.collaborationMode as { mode?: unknown } | undefined)?.mode;
    thread = {
      approval: typeof params.approvalPolicy === 'string' ? params.approvalPolicy : thread.approval,
      mode: typeof mode === 'string' ? mode : thread.mode,
      access: accessOf(params) ?? thread.access,
    };
  };
  const endTurn = (codex: Codex, generation: number, status: 'completed' | 'interrupted') => {
    if (!running || running.generation !== generation) return;
    const { id, item } = running;
    running = null;
    record({ kind: 'turn', generation, turnId: id, ended: true });
    if (item) codex.push({ method: 'item/completed', params: { threadId: MODEL_THREAD, turnId: id, item: { id: item, type: 'contextCompaction' } } });
    codex.push({ method: 'turn/completed', params: { threadId: MODEL_THREAD, turn: { id, items: [], status } } });
  };
  const startTurn = (codex: Codex, generation: number, notify: boolean) => {
    const id = `native-turn-${++turns}`;
    running = { id, generation };
    world.startedTurns.add(id);
    record({ kind: 'turn', generation, turnId: id, ended: false });
    if (notify) codex.push({ method: 'turn/started', params: { threadId: MODEL_THREAD, turn: { id, items: [], status: 'inProgress' } } });
    return id;
  };

  function settle(codex: Codex, generation: number, frame: Received, answer: Answer) {
    if (gone(generation)) return;
    const id = frame.id!;
    if (answer === 'write-error') { settle(codex, generation, frame, 'accepted'); return; }
    if (answer === 'burst') {
      settle(codex, generation, frame, 'accepted');
      exit(generation);
      return;
    }
    if (answer === 'exit') { exit(generation); return; }
    if (answer === 'stream-lost') {
      record({ kind: 'lost', generation, id, applied: false });
      codex.process.stdout.emit('error', new Error('Codex lost its output stream.'));
      return;
    }
    if (answer === 'lost-dropped') { record({ kind: 'lost', generation, id, applied: false }); return; }
    if (answer === 'refused') {
      record({ kind: 'answered', generation, id, refused: true });
      codex.push({ id, error: { code: -32600, message: 'Codex refused the request.' } });
      return;
    }
    const reply = (result: CodexJsonObject) => {
      if (answer === 'lost-applied') { record({ kind: 'lost', generation, id, applied: true }); return; }
      record({ kind: 'answered', generation, id, refused: false });
      codex.push({ id, result });
    };
    const { method, params } = frame;
    if (method === 'thread/resume') {
      apply(params);
      const type = SANDBOX_TYPE[thread.access] ?? 'readOnly';
      reply({ thread: { id: MODEL_THREAD }, approvalPolicy: thread.approval, approvalsReviewer: 'user', model: 'gpt-6.1-sol', reasoningEffort: 'medium',
        sandbox: { type }, ...(thread.access.startsWith(':') ? { activePermissionProfile: { id: thread.access, extends: null } } : {}) });
    } else if (method === 'thread/settings/update') {
      apply(params);
      reply({});
    } else if (method === 'turn/start' || method === 'thread/compact/start') {
      if (method === 'turn/start') apply(params);
      if (method === 'thread/compact/start' && answer === 'accepted' && world.warnBeforeCompaction) {
        codex.push({ method: 'warning', params: { threadId: MODEL_THREAD, message: 'Codex is close to the context window.' } });
      }
      const turnId = startTurn(codex, generation, false);
      reply(method === 'turn/start' ? { turn: { id: turnId, items: [], status: 'inProgress' } } : {});
      if (answer === 'accepted') codex.push({ method: 'turn/started', params: { threadId: MODEL_THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } });
      // A compaction's turn carries its one item, which the operation publishes to the application.
      if (method === 'thread/compact/start' && answer === 'accepted' && running?.id === turnId) {
        running.item = `compaction-item-${turnId}`;
        codex.push({ method: 'item/started', params: { threadId: MODEL_THREAD, turnId, item: { id: running.item, type: 'contextCompaction' } } });
      }
      if (!world.turnsRun) endTurn(codex, generation, 'completed');
    } else if (method === 'turn/interrupt') {
      if (live()?.id !== params.turnId) { reply({}); return; }
      if (world.interrupt === 'never') return;
      if (world.interrupt === 'answer-then-end') reply({});
      endTurn(codex, generation, 'interrupted');
      if (world.interrupt === 'end-then-answer') reply({});
      if (world.interrupt === 'end-only') record({ kind: 'lost', generation, id, applied: true });
    } else if (method === 'collaborationMode/list') {
      if (world.exitAtModes && generation === 1) { exit(generation); return; }
      reply({ data: [PLAN_PRESET, DEFAULT_PRESET] });
    } else if (method === 'config/read') {
      reply({ config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} });
    } else reply({ userAgent: 'codex_cli_rs/0.167.2' });
  }

  function exit(generation: number) {
    const entry = processes[generation - 1]!;
    if (running?.generation === generation) running = null;
    entry.exited = true;
    record({ kind: 'exited', generation });
    entry.codex.exit(1);
  }

  function spawn(): Codex {
    const generation = processes.length + 1;
    const codex = createScriptedCodexProcess([], (message: CodexAppServerOutboundMessage, process) => {
      if (!('method' in message)) return;
      const params = (message.params ?? {}) as CodexJsonObject;
      record({ kind: 'received', generation, ...('id' in message ? { id: message.id } : {}), method: message.method, params, running: live()?.id ?? null, thread });
      const frame = log.at(-1) as Received;
      if (!('id' in message)) return;
      if (world.hold(frame)) {
        // A pipe that resets after the frame went is no evidence about it: Codex runs on until it answered.
        const obey = world.writeFails(frame) ? process.ignoreShutdown() : undefined;
        held.push({ frame, release: (answer) => { settle(process, generation, frame, answer); obey?.(); } });
        world.holding.resolve();
        if (obey) return Promise.reject(Object.assign(new Error('Codex\'s input pipe reset after the frame was delivered.'), { code: 'ECONNRESET' }));
        return;
      }
      const answer = () => settle(process, generation, frame, 'accepted');
      if (world.closedAt !== undefined && world.delayAfterClose > 0) setTimeout(answer, world.delayAfterClose);
      else answer();
    });
    const entry: (typeof processes)[number] = { codex, exited: false, signals: [], inputEnded: false };
    processes.push(entry);
    codex.process.stdin.once('finish', () => {
      entry.inputEnded = true;
      record({ kind: 'stopping', generation });
    });
    const child = codex.process as unknown as { kill: (signal?: NodeJS.Signals) => boolean };
    const kill = child.kill.bind(child);
    child.kill = (signal = 'SIGTERM') => {
      entry.signals.push(signal);
      if (signal === 'SIGKILL') entry.obey?.();
      return kill(signal);
    };
    // However it ends, killed, its input closed or exiting itself, the process and its native turn end here.
    (codex.process as unknown as NodeJS.EventEmitter).once('exit', () => {
      if (log.some((event) => event.kind === 'exited' && event.generation === generation)) return;
      record({ kind: 'exited', generation });
    });
    return codex;
  }

  return world;
}

export type ModelCodex = ReturnType<typeof createModelCodex>;

/** Resolves once nothing has changed in Codex's log for a few timer turns: the session waits on Codex or on time. */
export async function quiet(world: ModelCodex, rounds = 4): Promise<void> {
  let seen = -1;
  let still = 0;
  while (still < rounds) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    still = world.log.length === seen ? still + 1 : 0;
    seen = world.log.length;
  }
}
