// ------------------------------------------------------------------------------------------------
//                disposalModel.ts - Disposal's reference model, from item 7, judged on what OpenCode saw (reviews 30 A and 31 A)
// ------------------------------------------------------------------------------------------------

/** How many of a server's stop attempts fail before one stops it; `always`: none does. */
export type StopFate = 0 | 1 | 2 | 'always';
/** How OpenCode settles a close's put-back: applied, refused (HTTP 400), or its server exits with it unanswered. */
export type ReceiptFate = 'applied' | 'refused' | 'exit';

export interface SessionPlan {
  /** The stop fate of every server the session uses, a replacement's included. */
  readonly fate: StopFate;
  /** A stop that succeeds returns before its server's exit, which comes at an `exits` step. */
  readonly lateExit?: boolean;
  readonly receipt: ReceiptFate;
  /** The session follows OpenCode's own agent, which its catalog leaves unread: close cannot put it back. */
  readonly unreadDefault?: boolean;
  /** The member's selection is still unanswered as the run begins, close's put-back queued behind it until `selected`. */
  readonly pendingSelection?: boolean;
}

/**
 * A session's steps: its server exits on its own (`lost`); the application closes it; its close reaches a server (the
 * live one, else a replacement it starts); OpenCode answers the put-back; the close attempt's deadline; the application
 * asks close again; the server's event stream drops (`sse`), its connection going on. A probe starts and ends. Disposal
 * begins, and its deadline comes. Servers whose stop returned exit (`exits`). Time passes (`passes`): every deadline
 * still to come comes, and every exit.
 */
export type Step =
  | Readonly<{ actor: number; kind: 'lost' | 'close' | 'reach' | 'answer' | 'deadline' | 'again' | 'sse' | 'selected' }>
  | Readonly<{ actor: 'probe'; kind: 'start' | 'end' }>
  | Readonly<{ actor: 'disposal'; kind: 'dispose' | 'deadline' }>
  | Readonly<{ actor: 'opencode'; kind: 'exits' }>
  | Readonly<{ actor: 'time'; kind: 'passes' }>;

export interface DisposalScenario {
  readonly sessions: readonly SessionPlan[];
  readonly probe?: StopFate;
  readonly order: readonly Step[];
}

/**
 * The driver's timeline: what the scripted OpenCode saw (a launch, a stop attempt and its outcome, an exit, a request
 * and its answer), what the scripted actors did (an owner letting its server go, a close's end, a deadline), and what
 * the provider gave out (a report, a put-back's end, disposal's result). Nothing of the registry's own state.
 */
export type DisposalEvent =
  | Readonly<{ type: 'step'; step: Step }>
  | Readonly<{ type: 'launch'; server: number; owner: string; fate: StopFate }>
  | Readonly<{ type: 'refused'; server: number; owner: string }>
  | Readonly<{ type: 'stop'; server: number; outcome: 'failed' | 'stopped' }>
  | Readonly<{ type: 'exit'; server: number }>
  | Readonly<{ type: 'write'; server: number; session: number }>
  | Readonly<{ type: 'answer'; server: number; session: number; fate: 'applied' | 'refused' }>
  | Readonly<{ type: 'selected'; session: number }>
  | Readonly<{ type: 'read'; server: number; session: number }>
  | Readonly<{ type: 'release'; server: number }>
  | Readonly<{ type: 'close-ended'; session: number }>
  | Readonly<{ type: 'deadline'; session: number }>
  | Readonly<{ type: 'unreached'; session: number }>
  | Readonly<{ type: 'restore-ended'; session: number }>
  | Readonly<{ type: 'report'; session: number; code: string }>
  | Readonly<{ type: 'quiet' }>
  | Readonly<{ type: 'disposal'; result: 'completed' | 'failed' | 'pending' }>;

/** Item 7: one drain tries a failed stop again, up to three times. */
const ATTEMPTS = 3;
const UNCONFIRMED = 'opencode_setting_unconfirmed';
const LATE = 'opencode_settings_restored_late';
const NOT_RESTORED = 'opencode_settings_not_restored';
const DEFAULT_NOT_RESTORED = 'opencode_default_not_restored';
const FINAL = new Set([LATE, NOT_RESTORED, DEFAULT_NOT_RESTORED, 'opencode_setting_unreadable']);

interface Server {
  readonly owner: string;
  readonly fate: StopFate;
  running: boolean;
  released: boolean;
  /** A stop succeeded, its exit to come. */
  stopping: boolean;
  /** Failed stop attempts since disposal began, and the owner's own stops since then. */
  failed: number;
  ownStops: number;
  /** A put-back sent to it OpenCode has not answered, or answered without the report read after it. */
  receipt?: Readonly<{ session: number; answered: boolean }>;
}

/**
 * Every way `events` departs from item 7: disposal reported complete with a server running or still to start, or failed
 * with none surviving its stops; a server refused before disposal completed (admission ends only at the seal); a server stopped while its owner (a close that may still use it) holds it before every
 * close ended or disposal's deadline, or while a put-back OpenCode has yet to answer, or to report after, is open on it;
 * at a quiet point of a drain, a server free to stop that is neither stopping nor past its attempts; more failed stops
 * in a drain than its attempts and its owner's own; a put-back's reports, at any point, other than one unconfirmed
 * notice for a deadline that found it open and then one outcome matching what OpenCode holds, given once OpenCode answered.
 */
export function disposalViolations(scenario: DisposalScenario, events: readonly DisposalEvent[]): string[] {
  const violations: string[] = [];
  const servers = new Map<number, Server>();
  const ended = new Set<number>();
  let [draining, deadlinePassed, completed, owedAtDeadline, probing] = [false, false, false, false, false];
  const gate = () => deadlinePassed || scenario.sessions.every((_, index) => ended.has(index));
  const running = () => [...servers.entries()].filter(([, server]) => server.running).map(([id]) => id);
  const sessions = scenario.sessions.map((plan) => ({ plan, stored: plan.pendingSelection ? (plan.unreadDefault ? 'default' : 'build') : 'triage',
    told: [] as string[], late: false, restoring: true, pending: false, closing: false }));
  for (const [index, event] of events.entries()) {
    const at = `#${index}`;
    if (event.type === 'step' && event.step.actor === 'probe') probing = event.step.kind === 'start';
    if (event.type === 'step' && event.step.actor === 'disposal') {
      if (event.step.kind === 'dispose') {
        draining = true;
        for (const session of sessions) session.closing = true;
      } else deadlinePassed = true;
    } else if (event.type === 'step' && typeof event.step.actor === 'number' && event.step.kind === 'close') sessions[event.step.actor]!.closing = true;
    else if (event.type === 'selected') sessions[event.session]!.stored = 'triage';
    else if (event.type === 'launch') {
      if (completed) violations.push(`${at} server ${event.server} started after disposal reported completed`);
      servers.set(event.server, { owner: event.owner, fate: event.fate, running: true, released: false, stopping: false, failed: 0, ownStops: 0 });
    } else if (event.type === 'refused') {
      // Admission ends only at the seal: once disposal completed, never before.
      if (!completed) violations.push(`${at} server ${event.server} refused before disposal completed`);
    } else if (event.type === 'release') {
      const server = servers.get(event.server)!;
      server.released = true;
      if (draining) server.ownStops += 1;
    } else if (event.type === 'stop') {
      const server = servers.get(event.server)!;
      if (!server.released && !gate()) violations.push(`${at} server ${event.server} stopped while a close that may still use it holds it`);
      if (server.receipt) violations.push(`${at} server ${event.server} stopped while a put-back is open on it`);
      if (event.outcome === 'stopped') server.stopping = true;
      else if (draining && ++server.failed > ATTEMPTS + server.ownStops) violations.push(`${at} server ${event.server} stopped again past its attempts`);
    } else if (event.type === 'exit') {
      const server = servers.get(event.server)!;
      server.running = false;
      if (server.receipt) sessions[server.receipt.session]!.pending = false;
      delete server.receipt;
    } else if (event.type === 'write') {
      servers.get(event.server)!.receipt = { session: event.session, answered: false };
      sessions[event.session]!.pending = true;
    } else if (event.type === 'answer') {
      servers.get(event.server)!.receipt = { session: event.session, answered: true };
      const session = sessions[event.session]!;
      session.pending = false;
      if (event.fate === 'applied') session.stored = 'build';
    } else if (event.type === 'read') {
      const server = servers.get(event.server)!;
      if (server.receipt?.answered) delete server.receipt;
    } else if (event.type === 'close-ended') ended.add(event.session);
    else if (event.type === 'deadline') {
      const session = sessions[event.session]!;
      if (session.restoring) session.late = true;
    } else if (event.type === 'restore-ended') sessions[event.session]!.restoring = false;
    else if (event.type === 'report' && (event.code === UNCONFIRMED || FINAL.has(event.code))) {
      violations.push(...told(at, event.session, sessions[event.session]!, event.code));
    } else if (event.type === 'quiet' && draining && !completed) {
      for (const id of running()) {
        const server = servers.get(id)!;
        const free = (server.released || gate()) && !server.receipt && !server.stopping;
        if (free && server.failed < ATTEMPTS) violations.push(`${at} server ${id}'s stop waits on another's`);
      }
    } else if (event.type === 'disposal') {
      draining = false;
      const left = running();
      if (event.result === 'pending') violations.push('disposal never ended');
      if (event.result === 'completed' && left.length > 0) violations.push(`${at} disposal completed with servers ${left.join(', ')} running`);
      // Failed only with a server surviving its stops, or a close or server still owed at disposal's deadline.
      if (event.result === 'failed' && !left.some((id) => servers.get(id)!.fate === 'always') && !owedAtDeadline) {
        violations.push(`${at} disposal failed with no server surviving its stops and nothing owed at its deadline`);
      }
      completed ||= event.result === 'completed';
    }
    if (event.type === 'step' && event.step.actor === 'disposal' && event.step.kind === 'deadline') {
      // At disposal's deadline, its result: a close or a probe still running, or a server not yet exited, owes a failure.
      owedAtDeadline ||= scenario.sessions.some((_, session) => !ended.has(session)) || probing || running().length > 0;
    }
  }
  for (const [index, session] of sessions.entries()) {
    const [unconfirmed, ...finals] = session.late ? session.told : [undefined, ...session.told];
    // A put-back OpenCode never answered owes no outcome yet: only its unconfirmed notice.
    const owed = session.pending ? [] : outcomes(session, session.late);
    if ((session.late && unconfirmed !== UNCONFIRMED) || finals.length !== (owed.length > 0 ? 1 : 0) || (finals[0] !== undefined && !owed.includes(finals[0]))) {
      violations.push(`session ${index} reported ${JSON.stringify(session.told)}, owed ${session.late ? 'unconfirmed, then ' : ''}${JSON.stringify(owed)}`);
    }
  }
  return violations;
}

/**
 * The outcomes what OpenCode holds allows, one of which is owed: none for a put-back made in time, back late, or, while
 * OpenCode holds the provider's value, not put back (for a session following OpenCode's own unread agent, that close
 * could not put the default back too).
 */
function outcomes(session: Pick<Told, 'plan' | 'stored'>, late: boolean): readonly string[] {
  if (session.stored === 'build' || session.stored === 'default') return late ? [LATE] : [];
  return session.plan.unreadDefault ? [NOT_RESTORED, DEFAULT_NOT_RESTORED] : [NOT_RESTORED];
}

type Told = { plan: SessionPlan; stored: string; told: string[]; late: boolean; pending: boolean };
/** A report as it is given: unconfirmed once, before any outcome; one outcome, once OpenCode answered, matching what it holds. */
function told(at: string, index: number, session: Told, code: string): string[] {
  const found: string[] = [];
  const finals = session.told.filter((entry) => FINAL.has(entry));
  if (code === UNCONFIRMED) {
    if (session.told.includes(UNCONFIRMED)) found.push(`${at} session ${index} told unconfirmed twice`);
    if (finals.length > 0) found.push(`${at} session ${index} told unconfirmed after its outcome`);
    if (!session.late) found.push(`${at} session ${index} told unconfirmed with no deadline finding its put-back open`);
  } else {
    if (finals.length > 0) found.push(`${at} session ${index} told a second outcome, ${code}`);
    if (session.pending) found.push(`${at} session ${index} told ${code} before OpenCode answered its put-back`);
    if (!outcomes(session, true).includes(code)) found.push(`${at} session ${index} told ${code} while OpenCode holds ${session.stored}`);
    if (code === LATE && !session.late) found.push(`${at} session ${index} told ${code} with no deadline passed`);
  }
  session.told.push(code);
  return found;
}
