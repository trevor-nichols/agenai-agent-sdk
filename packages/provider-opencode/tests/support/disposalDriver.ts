// ------------------------------------------------------------------------------------------------
//                disposalDriver.ts - Disposal's registry driven as the instance drives it, against scripted sessions, probes and OpenCode (reviews 30 A and 31 A)
// ------------------------------------------------------------------------------------------------

import { openCodeBackgroundWrites } from '../../src/node/joinedCalls.js';
import { createOpenCodeServerRegistry } from '../../src/node/serverRegistry.js';
import { createOpenCodeRestoreReports } from '../../src/node/sessionClose.js';
import { createOpenCodeSessionSettings, type OpenCodeCloseOutcome } from '../../src/node/sessionSettings.js';
import { OpenCodeTransportError } from '../../src/node/transport/client.js';
import type { DisposalEvent, DisposalScenario, Step } from './disposalModel.js';
import { createScriptedOpenCode, EFFECTIVE, Gone, UNREAD, type Attempt, type Server, type Session } from './disposalOpenCode.js';

const settle = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

/**
 * Runs `scenario`'s steps through the real registry, settings controller and close's reports, settling every promise
 * between two steps, as the instance runs them: each server registered as it is launched; a close registering each
 * attempt as acquiring, keeping the server its put-back reaches until the put-back ends or finds it gone, and stopping
 * every server it launched once the put-back ended; the runtime letting a server go whose event stream dropped or that
 * exited; disposal closing every session and draining, released once every close's work ended or at its deadline. The
 * scripted OpenCode fails a stop as its fate says, exits once stopped (or at `exits`), answers reads at once and the
 * put-back as its fate says. The timeline records only what OpenCode saw, what the actors did and what was given out.
 */
export async function driveDisposal(scenario: DisposalScenario): Promise<readonly DisposalEvent[]> {
  const events: DisposalEvent[] = [];
  const registry = createOpenCodeServerRegistry();
  let [draining, disposed, deadlined, result] = [false, false, false, undefined as 'completed' | 'failed' | undefined];
  const gate = Promise.withResolvers<void>();

  const { exit, serve, release, client, exits } = createScriptedOpenCode(registry, events);

  const sessions: Session[] = [];
  for (const [index, plan] of scenario.sessions.entries()) {
    const first = serve(`session:${index}`, plan.fate, plan.lateExit);
    const session: Session = { index, plan, settings: createOpenCodeSessionSettings({ nativeSessionId: `ses_disposal_${index}`, selections: new Map() }),
      launched: [first], server: first, retired: new Set(), stored: plan.unreadDefault ? undefined : 'build', closing: false, restoring: false, done: false };
    const selected = session.settings.select({ client: client(session, first), owner: openCodeBackgroundWrites, effective: plan.unreadDefault ? UNREAD : EFFECTIVE,
      selections: new Map([['agent', 'triage']]) }).catch(() => undefined);
    if (!plan.pendingSelection) await selected;
    await settle();
    sessions.push(session);
  }

  const finish = (attempt: Attempt, error?: unknown) => {
    if (!attempt.open) return;
    attempt.open = false;
    if (error === undefined) attempt.settled.resolve();
    else attempt.settled.reject(error);
  };
  // As the adapter's close: every attempt acquiring until it settles, at its work's end or its deadline.
  const attempt = (session: Session, byDisposal: boolean) => {
    const next: Attempt = { open: true, settled: Promise.withResolvers(), byDisposal };
    void next.settled.promise.catch(() => undefined);
    session.attempt = next;
    registry.acquiring(next.settled.promise);
    void session.work!.then(() => finish(next), (error: unknown) => finish(next, error));
  };
  // As `sessionClose.ts` and `closeReach.ts`: each reach waits for a server while an attempt runs; the put-back keeps
  // the one it reached until it ends or finds it gone; once it ended, every server the session launched is let go.
  const close = (session: Session, byDisposal: boolean) => {
    session.closing = true;
    const reports = session.reports = createOpenCodeRestoreReports((code) => { events.push({ type: 'report', session: session.index, code }); });
    session.restoring = true;
    const job: Promise<OpenCodeCloseOutcome> = session.settings.close({
      owner: openCodeBackgroundWrites,
      async client() {
        if (!session.attempt?.open) {
          events.push({ type: 'unreached', session: session.index });
          throw new Error('opencode_close_unreached');
        }
        const reaching = session.reaching = Promise.withResolvers<Server>();
        const server = await reaching.promise.catch((error: unknown) => {
          events.push({ type: 'unreached', session: session.index });
          throw error;
        });
        const gone = Promise.withResolvers<void>();
        server.lease!.keep(Promise.race([job, gone.promise]));
        return client(session, server, gone.resolve);
      },
      effective: () => (session.plan.unreadDefault ? UNREAD : EFFECTIVE), report: reports.tell, gone: (error) => error instanceof Gone,
    });
    const restored = job.then(reports.settled, reports.failed).finally(() => {
      session.restoring = false;
      events.push({ type: 'restore-ended', session: session.index });
    });
    session.work = (async () => {
      await restored;
      const failures = (await Promise.allSettled(session.launched.filter((server) => server.running).map(release))).filter(({ status }) => status === 'rejected');
      if (failures.length > 0) throw new Error('opencode_process_termination_failed');
    })().finally(() => {
      session.done = true;
      events.push({ type: 'close-ended', session: session.index });
    });
    void session.work.catch(() => undefined);
    attempt(session, byDisposal);
  };
  const expire = (session: Session) => {
    events.push({ type: 'deadline', session: session.index });
    if (session.restoring && session.settings.holdsChanges()) session.reports!.expired();
    // A reach still trying gives up at its attempt's deadline.
    session.reaching?.reject(new Error('opencode_close_unreached'));
    session.reaching = undefined;
    finish(session.attempt!, session.done ? undefined : new Error('opencode_close_deadline_exceeded'));
  };

  let probe: { server: Server; run: PromiseWithResolvers<void> } | undefined;
  const disposal = {
    dispose() {
      disposed = true;
      for (const session of sessions) {
        if (!session.closing) close(session, true);
        else if (!session.attempt!.open && !session.done) attempt(session, true);
      }
      const works = Promise.allSettled(sessions.map((session) => session.work));
      draining = true;
      // As the driver's cleanup: the drain, and every session's close, which fails disposal while still owed at its deadline.
      const closes = Promise.all(sessions.map((session) => Promise.race([session.work!.then(() => true, () => true), gate.promise.then(() => false)])));
      // Every close is owed to the drain: one still running at disposal's deadline leaves admission open for its retry.
      const owed = closes.then((closed) => { if (!closed.every(Boolean)) throw new Error('opencode_close_deadline_exceeded'); });
      const drained = registry.drain(Promise.race([works, gate.promise]), [owed]).then(() => true, () => false);
      // As the instance's dispose: it returns at its deadline, the drain going on, a receipt OpenCode never answers holding it.
      const composed = Promise.all([drained, closes]).then(([ok, closed]) => (ok && closed.every(Boolean) ? 'completed' as const : 'failed' as const));
      void Promise.race([composed, gate.promise.then(() => 'failed' as const)]).then((outcome) => {
        result = outcome;
        draining = false;
        events.push({ type: 'disposal', result: outcome });
      });
    },
    deadline() {
      if (!disposed || deadlined) return;
      deadlined = true;
      gate.resolve();
      for (const session of sessions) if (session.attempt?.open && session.attempt.byDisposal) expire(session);
    },
  };

  for (const step of scenario.order) {
    if (step.actor === 'time') {
      // Time passes: every deadline still to come comes, and every server stopped exits, until nothing moves.
      for (let round = 0; round < 8; round += 1) {
        for (const session of sessions) {
          if (!session.attempt?.open) continue;
          events.push({ type: 'step', step: { actor: session.index, kind: 'deadline' } });
          expire(session);
        }
        if (disposed && !deadlined) {
          events.push({ type: 'step', step: { actor: 'disposal', kind: 'deadline' } });
          disposal.deadline();
        }
        events.push({ type: 'step', step: { actor: 'opencode', kind: 'exits' } });
        exits();
        await settle();
        events.push({ type: 'quiet' });
      }
      continue;
    }
    events.push({ type: 'step', step });
    run(step);
    await settle();
    events.push({ type: 'quiet' });
  }
  if (result === undefined && draining) events.push({ type: 'disposal', result: 'pending' });
  return events;

  function run(step: Step) {
    if (step.actor === 'disposal') return disposal[step.kind]();
    if (step.actor === 'opencode') return exits();
    if (step.actor === 'time') return undefined;
    if (step.actor === 'probe') {
      if (step.kind === 'start') {
        probe = { server: serve('probe', scenario.probe ?? 0), run: Promise.withResolvers() };
        registry.acquiring(probe.run.promise);
      } else if (probe) void release(probe.server).catch(() => undefined).finally(() => probe!.run.resolve());
      return undefined;
    }
    // A step whose moment passed does nothing: a reach no put-back waits for, an answer to a put-back never sent, a
    // deadline with no attempt running, close asked again while an attempt runs (it joins).
    const session = sessions[step.actor]!;
    const plan = scenario.sessions[step.actor]!;
    const current = session.server;
    if (step.kind === 'lost' || step.kind === 'sse') {
      if (!current.running || session.retired.has(current)) return undefined;
      if (step.kind === 'lost') exit(current);
      // The runtime lets a failed connection go at once (`materializationRuntime.ts`); one whose stream dropped still answers.
      session.retired.add(current);
      void release(current).catch(() => undefined);
    } else if (step.kind === 'close') {
      if (!session.closing) close(session, false);
    } else if (step.kind === 'selected') {
      session.selecting?.();
      session.selecting = undefined;
    } else if (step.kind === 'reach') {
      const reaching = session.reaching;
      if (!reaching) return undefined;
      session.reaching = undefined;
      if (!current.running || session.retired.has(current)) {
        try {
          session.server = serve(`session:${session.index}`, plan.fate, plan.lateExit);
        } catch (error) {
          reaching.reject(error);
          return undefined;
        }
        session.launched.push(session.server);
      }
      reaching.resolve(session.server);
    } else if (step.kind === 'answer') {
      const answer = session.answer;
      if (!answer || !answer.server.running) return undefined;
      session.answer = undefined;
      if (plan.receipt === 'exit') return exit(answer.server);
      events.push({ type: 'answer', server: answer.server.id, session: session.index, fate: plan.receipt });
      if (plan.receipt === 'applied') answer.resolve();
      else answer.reject(new OpenCodeTransportError('invalid_request', 'session.agent', { status: 400, sourceTag: 'InvalidRequestError' }));
    } else if (step.kind === 'deadline') {
      if (session.attempt?.open) expire(session);
    } else if (!session.attempt?.open && !session.done && session.closing) attempt(session, false);
    return undefined;
  }
}
