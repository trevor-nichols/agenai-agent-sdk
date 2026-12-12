// ------------------------------------------------------------------------------------------------
//                sessionModelOracle.ts - What a close may write and must report, derived from Codex's own log alone - Dependencies: sessionModelCodex, sessionModelRun
// ------------------------------------------------------------------------------------------------

import { accessOf, FOUND, SETTING_METHODS, type NativeThread, type Received, type WorldEvent } from './sessionModelCodex.js';
import { MODEL_DEADLINE_MS, type Observation } from './sessionModelSchedule.js';

const ROUTING = new Set(['threadId', 'cwd']);
const OPENING = new Set(['initialize', 'initialized', 'config/read', 'account/login/start']);
const PARAM: Readonly<Record<keyof NativeThread, string>> = { approval: 'approvalPolicy', mode: 'collaborationMode', access: 'permissions' };
const KEYS = Object.keys(FOUND) as (keyof NativeThread)[];

const settingKeys = (params: object) => Object.keys(params).filter((key) => !ROUTING.has(key)).sort();
const moved = (thread: NativeThread) => KEYS.filter((key) => thread[key] !== FOUND[key]);
const restoresFound = (key: string, value: unknown) => (key === 'approvalPolicy' && value === FOUND.approval)
  || (key === 'collaborationMode' && (value as { mode?: unknown } | undefined)?.mode === FOUND.mode)
  || (key === 'permissions' && value === FOUND.access);
/** Whether a request carries a setting Codex keeps on the thread. */
const carriesSetting = (frame: Received) => ['approvalPolicy', 'collaborationMode', 'permissions', 'sandbox', 'sandboxPolicy', 'model', 'effort']
  .some((key) => frame.params[key] !== undefined);
const carries = (frame: Received, key: string, value: string) =>
  key === 'approval_policy' ? frame.params.approvalPolicy === value : accessOf(frame.params) === value;

/** Every way the observed run breaks the close's rules, each named with the frame that shows it. */
export function violations(observation: Observation): string[] {
  const { log, cutSeq, schedule, reports } = observation;
  const problems: string[] = [];
  if (!observation.cutReached) return ['the schedule never reached its cut'];
  // Every deadline is the model's own, checked exactly: the run's clock is fake, and work between its timers takes no time.
  const received = log.filter((event): event is Received => event.kind === 'received');
  const writes = (frames: readonly Received[]) => frames.filter((frame) => SETTING_METHODS.has(frame.method) && frame.id !== undefined);
  const answerOf = (frame: Received) => log.find((event) => (event.kind === 'answered' || event.kind === 'lost')
    && event.generation === frame.generation && event.id === frame.id);
  const answeredBefore = (frame: Received, seq: number) => {
    const answer = answerOf(frame);
    return answer?.kind === 'answered' && answer.seq < seq;
  };
  const before = received.filter((frame) => frame.seq < cutSeq);
  const after = received.filter((frame) => frame.seq >= cutSeq);
  // No ordinary turn competes with a native turn that runs, a compaction's included.
  for (const frame of received) {
    if (frame.method === 'turn/start' && frame.running !== null) problems.push(`turn/start to process ${frame.generation} while native turn ${frame.running} runs`);
  }
  // A restore may be due when the thread differs from how the session found it, or a write may still change it.
  const due = moved(observation.threadAtClose).length > 0 || writes(before).some((frame) => !answeredBefore(frame, cutSeq));

  // Codex's process exit was observed before `seq`, whoever began its stop.
  const exitedBy = (generation: number, seq: number) => log.some((event) => event.kind === 'exited' && event.generation === generation && event.seq < seq);
  // After the close began, one process at a time opens the thread: a later one only once the one before exited.
  const openers = [...new Set(after.filter((frame) => OPENING.has(frame.method) || frame.method === 'thread/resume').map((frame) => frame.generation))];
  openers.slice(1).forEach((generation, index) => {
    const first = after.find((frame) => frame.generation === generation)!;
    if (!exitedBy(openers[index]!, first.seq)) problems.push(`processes ${openers[index]} and ${generation} both opened the thread after the close began`);
  });
  // One process at a time holds the thread: a process resumes it only once every earlier one that did has exited.
  const resumers = [...new Set(received.filter((frame) => frame.method === 'thread/resume').map((frame) => frame.generation))];
  resumers.forEach((generation, index) => {
    const first = received.find((frame) => frame.generation === generation && frame.method === 'thread/resume')!;
    const running = resumers.slice(0, index).filter((earlier) => !exitedBy(earlier, first.seq));
    if (running.length > 0) problems.push(`process ${generation} resumed the thread while process ${running.join(', ')}, which held it, still ran`);
  });
  // Each report, as it is made, matches what Codex had seen by then: a restore write stays open until Codex answers it or
  // its process's exit is observed, and only then may the close report it settled.
  const restoreWrites = (seq: number) => received.filter((frame) => frame.method === 'thread/settings/update' && frame.id !== undefined
    && frame.seq >= cutSeq && frame.seq < seq);
  const answeredBy = (frame: Received, seq: number) => log.find((event) => event.kind === 'answered' && event.generation === frame.generation
    && event.id === frame.id && event.seq < seq) as (WorldEvent & { refused?: boolean }) | undefined;
  const openAt = (seq: number) => restoreWrites(seq).filter((frame) => !answeredBy(frame, seq) && !exitedBy(frame.generation, seq));
  const reportEvents = log.filter((event): event is Extract<WorldEvent, { kind: 'report' }> => event.kind === 'report');
  for (const report of reportEvents) {
    if (report.reason === 'codex_settings_restored' && !restoreWrites(report.seq).some((frame) => answeredBy(frame, report.seq)?.refused === false)) {
      problems.push('a restored report before Codex accepted any restore');
    }
    if (report.reason === 'codex_settings_restore_unconfirmed' && openAt(report.seq).length === 0) problems.push('an unconfirmed report with no restore open');
    if (report.reason === 'codex_settings_not_restored' && openAt(report.seq).length > 0) {
      problems.push(`a not-restored report while the restore to process ${openAt(report.seq)[0]!.generation} was still open`);
    }
  }
  // Codex's later answer to a restore still open then settles it; a process that exits without answering leaves it
  // unconfirmed, which is then the close's report of it.
  const unconfirmedAt = reportEvents.find((event) => event.reason === 'codex_settings_restore_unconfirmed')?.seq;
  const answeredLater = unconfirmedAt !== undefined && openAt(unconfirmedAt).some((frame) => log.some((event) => event.kind === 'answered'
    && event.generation === frame.generation && event.id === frame.id && event.seq > unconfirmedAt));
  if (answeredLater && !reportEvents.some((event) => event.seq > unconfirmedAt
    && (event.reason === 'codex_settings_restored' || event.reason === 'codex_settings_not_restored'))) {
    problems.push('an unconfirmed restore that never settled');
  }
  const leftUnconfirmed = unconfirmedAt !== undefined && !answeredLater;
  let updates = 0;
  let lastUpdate: Received | undefined;
  for (const frame of after) {
    const where = `${frame.method} to process ${frame.generation} after the close began`;
    if (frame.at > observation.closedAt + MODEL_DEADLINE_MS) problems.push(`${where} ${Math.round(frame.at - observation.closedAt)} ms after it began, past its deadline`);
    if (frame.method === 'turn/interrupt') {
      if (!observation.startedTurns.has(String(frame.params.turnId))) problems.push(`${where} names no turn Codex started`);
    } else if (OPENING.has(frame.method) || frame.method === 'thread/resume') {
      if (!due) problems.push(`${where}, with nothing to return`);
      const keys = frame.method === 'thread/resume' ? settingKeys(frame.params) : [];
      if (keys.length > 0) problems.push(`${where} carries ${keys.join(', ')}`);
    } else if (frame.method === 'thread/settings/update') {
      // A second update repeats a restore only after the process that had the first exited without answering it.
      if (++updates > 1 && !(lastUpdate && exitedBy(lastUpdate.generation, frame.seq) && answerOf(lastUpdate)?.kind !== 'answered')) {
        problems.push(`${where} is a second update`);
      }
      lastUpdate = frame;
      const wrong = settingKeys(frame.params).filter((key) => !restoresFound(key, frame.params[key]));
      if (wrong.length > 0) problems.push(`${where} writes ${wrong.map((key) => `${key}=${JSON.stringify(frame.params[key])}`).join(', ')}`);
      if (frame.running !== null) problems.push(`${where} while native turn ${frame.running} runs`);
      // A request that carried a setting is settled by Codex's answer within the deadline: the close's restore waits for it
      // while its process runs, and past the deadline no restore goes at all.
      for (const earlier of received.filter((each) => each.seq < frame.seq && each.id !== undefined && carriesSetting(each))) {
        const ended = log.some((event) => event.kind === 'exited' && event.generation === earlier.generation && event.seq < frame.seq);
        if (!ended && !answeredBefore(earlier, frame.seq)) problems.push(`${where} went before Codex answered ${earlier.method}, with the deadline still running`);
      }
      // With every earlier write answered, the close knows the thread: it writes exactly what moved.
      if (writes(received.filter((each) => each.seq < frame.seq)).every((each) => answeredBefore(each, frame.seq))) {
        const needed = moved(frame.thread).map((key) => PARAM[key]).sort().join(', ');
        const wrote = settingKeys(frame.params).filter((key) => Object.values(PARAM).includes(key)).sort().join(', ');
        if (needed !== wrote) problems.push(`${where} writes [${wrote}] where Codex's answers left [${needed}] moved`);
      }
    } else problems.push(where);
  }

  const left = moved(observation.finalThread);
  // An unanswered compaction start leaves unknown whether a native turn runs, as an unanswered write leaves the thread.
  const work = received.filter((frame) => frame.method === 'thread/compact/start');
  const everythingAnswered = [...writes(received), ...work].every((frame) => answerOf(frame)?.kind === 'answered');
  // A process that had not ended when the close began can return the settings once Codex accepts its opening: one that
  // reached the thread already, or one still opening it whose every opening request Codex answered without refusing.
  const accepted = (frame: Received) => {
    const answer = answerOf(frame);
    return answer?.kind === 'answered' && !answer.refused;
  };
  const opening = (generation: number) => received.filter((frame) => frame.generation === generation && frame.id !== undefined
    && (OPENING.has(frame.method) || frame.method === 'thread/resume'));
  // A process ended or asked to stop before the close began cannot return the settings.
  const endedBefore = (generation: number) => log.some((event) => (event.kind === 'exited' || event.kind === 'stopping')
    && event.generation === generation && event.seq < cutSeq);
  const able = [...new Set(before.map((frame) => frame.generation))].filter((generation) => !endedBefore(generation)
    && opening(generation).every(accepted));
  // Codex refusing the close's restore is its answer: the provider no longer owns the value, and reports it instead.
  const restoreRefused = after.some((frame) => {
    const answer = frame.method === 'thread/settings/update' ? answerOf(frame) : undefined;
    return answer?.kind === 'answered' && answer.refused;
  });
  const restorable = everythingAnswered && !restoreRefused && !schedule.slow && schedule.interrupt !== 'never' && able.length > 0;
  if (reports.notRestored > 1 || reports.notApplied > 1) problems.push(`reported ${reports.notRestored} not restored and ${reports.notApplied} not applied`);
  if (left.length > 0 && reports.notRestored === 0 && !leftUnconfirmed) problems.push(`the thread was left with [${left.join(', ')}] moved, unreported`);
  if (left.length > 0 && restorable) problems.push(`Codex answered every write, yet the close left [${left.join(', ')}] moved`);
  if (left.length === 0 && reports.notRestored > 0 && everythingAnswered && !schedule.slow) problems.push('a not-restored report for a thread as it was found');
  // A process that exits under the close, whoever began its stop, is replaced while the deadline remains: only Codex's
  // refusal, a write left unanswered or the deadline ends the attempt, never an exit with time left.
  const exits = log.filter((event) => event.kind === 'exited' && event.seq >= cutSeq && event.at < observation.closedAt + MODEL_DEADLINE_MS / 2
    && event.generation !== observation.environmentGeneration);
  const refused = log.some((event) => event.kind === 'answered' && event.refused && event.seq >= cutSeq);
  // A write whose answer is lost ends the attempt only while its process runs on: one that exited with time left is replaced.
  const unanswered = [...writes(received), ...work].some((frame) => frame.seq >= cutSeq && answerOf(frame)?.kind === 'lost'
    && !exits.some((exit) => exit.generation === frame.generation));
  if (left.length > 0 && exits.length > 0 && !refused && !unanswered && !schedule.slow && schedule.interrupt !== 'never') {
    problems.push(`the close gave up with [${left.join(', ')}] moved after process ${exits.map((event) => event.generation).join(', ')} exited, with time left`);
  }
  // A close whose session had no process left when it began (one a failed turn discarded, or one the instance's
  // disposal stopped) reaches Codex through one of its own while the deadline remains, once each has exited.
  const processesAtClose = [...new Set(before.map((frame) => frame.generation))].filter((generation) => generation !== observation.environmentGeneration);
  const exitedEarly = (generation: number) => log.some((event) => event.kind === 'exited' && event.generation === generation
    && event.at < observation.closedAt + MODEL_DEADLINE_MS / 2);
  const opened = openers.filter((generation) => !before.some((frame) => frame.generation === generation));
  if (left.length > 0 && processesAtClose.every((generation) => endedBefore(generation) && exitedEarly(generation)) && opened.length === 0
    && everythingAnswered && !schedule.slow) {
    problems.push(`the close left [${left.join(', ')}] moved without reaching Codex again, with no process of the session left when it began`);
  }
  const latest = new Map(observation.selections);
  const unapplied = [...latest].filter(([key, value]) => !received.some((frame) => carries(frame, key, value)));
  if (reports.notApplied !== (unapplied.length > 0 ? 1 : 0)) {
    problems.push(`${reports.notApplied} not-applied reports where [${unapplied.map(([key]) => key).join(', ')}] reached no request`);
  }

  // In every schedule the close begins before a plan return's answer arrives, so the mode is the close's to return.
  if (observation.warnings.includes('codex_plan_mode_not_restored')) problems.push('the plan turn warned its mode stays, which was the close\'s to return');

  if (observation.resolvedAt === undefined) problems.push('the close never resolved');
  else if (observation.resolvedAt - observation.closedAt > MODEL_DEADLINE_MS) {
    problems.push(`the close took ${observation.resolvedAt - observation.closedAt} ms of its ${MODEL_DEADLINE_MS} ms deadline`);
  }
  for (const repeat of observation.repeats) {
    if (repeat.returnedAt === undefined) problems.push(`the ${repeat.by}'s repeated close never resolved`);
    else if (repeat.returnedAt - repeat.calledAt > MODEL_DEADLINE_MS) {
      problems.push(`the ${repeat.by}'s repeated close took ${repeat.returnedAt - repeat.calledAt} ms of its ${MODEL_DEADLINE_MS} ms deadline`);
    }
  }
  observation.processes.forEach((process, index) => {
    if (!process.killed && !process.exited) problems.push(`process ${index + 1} outlived the close and its grace`);
    // Codex's grace lets it stop the tool groups it started: SIGKILL only ever follows SIGTERM.
    if (process.signals[0] === 'SIGKILL') problems.push(`process ${index + 1} got SIGKILL without its grace`);
  });
  if (!observation.actionSettled) problems.push('the action never settled');
  const disposal = observation.disposal;
  // Owed work is returned exactly at the deadline, counted from the call's entry; anything else returns before it.
  if (disposal && (disposal.returnedIn === undefined || disposal.returnedIn > disposal.deadline
    || (disposal.outcome.kind === 'owed' && disposal.returnedIn !== disposal.deadline))) {
    problems.push(`the instance's dispose returned ${disposal.outcome.kind} ${disposal.returnedIn === undefined ? 'later than observed' : `at ${disposal.returnedIn} ms`}; its deadline is ${disposal.deadline} ms`);
  }
  // What each public call returned, against Codex's log when it returned: complete only once every process it owns
  // exited and no restore is open, owed work always named, and a failed home release reported by one of them.
  const generations = observation.processes.map((_, index) => index + 1);
  const running = (seq: number, exclude = 0) => generations.filter((generation) => generation !== exclude && !exitedBy(generation, seq));
  const close = observation.closeOutcome;
  const closes = [{ name: 'close', outcome: close, seq: observation.closeReturnedSeq },
    ...observation.repeats.map((repeat) => ({ name: `${repeat.by}'s repeated close`, outcome: repeat.outcome, seq: repeat.returnedSeq }))];
  for (const { name, outcome, seq } of closes) {
    if (outcome.kind === 'complete') {
      const left = running(seq, observation.environmentGeneration);
      if (left.length > 0) problems.push(`the ${name} returned complete while process ${left.join(', ')} still ran`);
      if (openAt(seq).length > 0) problems.push(`the ${name} returned complete while its restore was still open`);
    }
  }
  for (const [name, outcome] of [...closes.map((each) => [each.name, each.outcome] as const), ["instance's dispose", disposal?.outcome] as const]) {
    if (outcome?.kind === 'owed' && outcome.entries.length === 0) problems.push(`the ${name} returned owed work naming nothing`);
  }
  // A session home is released once its last release attempt succeeded; a failed one is owed until a later one does.
  const homes = log.filter((event): event is Extract<WorldEvent, { kind: 'home' }> => event.kind === 'home');
  const unreleased = (seq: number) => [...new Set(homes.map((event) => event.lease))]
    .filter((lease) => homes.filter((event) => event.lease === lease && event.seq < seq).at(-1)?.event !== 'released');
  // Each close's exact outcome, from Codex's log when it returned, in the order they returned. Failed only by a home
  // release that failed and is still not released when it returns, which no earlier close reported and the disposal did
  // not (a disposal that fails reports every failure its stops met); a failure a retry already undid is owed to no one.
  // Complete only once no process it owns still runs, no restore is open and no home is held; owed otherwise. A
  // rejection the log does not explain is a violation.
  const disposalReports = disposal?.outcome.kind === 'failed' ? disposal.returnedSeq : -1;
  let reportedThrough = -1;
  for (const { name, outcome, seq } of [...closes].sort((a, b) => a.seq - b.seq)) {
    const failures = homes.filter((event) => event.event === 'release_failed' && event.seq < seq && event.seq > reportedThrough
      && event.seq > disposalReports && unreleased(seq).includes(event.lease));
    const expected = failures.length > 0 ? 'failed'
      : running(seq, observation.environmentGeneration).length === 0 && openAt(seq).length === 0 && unreleased(seq).length === 0 ? 'complete' : 'owed';
    if (outcome.kind !== expected) {
      problems.push(`the ${name} returned ${outcome.kind}${outcome.kind === 'failed' ? ` (${outcome.message})` : ''}; Codex's log says ${expected}`);
    }
    if (outcome.kind === 'failed') reportedThrough = Math.max(reportedThrough, ...failures.map((event) => event.seq));
  }
  // The disposal's exact outcome: owed at its deadline while anything it owns runs or holds a home; before it, failed
  // while a failed home release is still not released, else complete.
  if (disposal && disposal.returnedIn !== undefined) {
    const seq = disposal.returnedSeq;
    const owes = running(seq).length > 0 || unreleased(seq).length > 0;
    const failing = homes.some((event) => event.event === 'release_failed' && event.seq < seq && unreleased(seq).includes(event.lease));
    const expected = disposal.returnedIn === disposal.deadline && owes ? 'owed' : failing ? 'failed' : 'complete';
    if (disposal.outcome.kind !== expected) {
      problems.push(`the instance's dispose returned ${disposal.outcome.kind}${disposal.outcome.kind === 'failed' ? ` (${disposal.outcome.message})` : ''}; Codex's log says ${expected}`);
    }
  }
  if (disposal?.outcome.kind === 'complete') {
    const left = running(disposal.returnedSeq);
    if (left.length > 0) problems.push(`the instance's dispose returned complete while process ${left.join(', ')} still ran`);
    const owed = unreleased(disposal.returnedSeq);
    if (owed.length > 0) problems.push(`the instance's dispose returned complete with session home ${owed.join(', ')} not released`);
  }
  const failedForGood = unreleased(Infinity).filter((lease) => homes.some((event) => event.lease === lease && event.event === 'release_failed'));
  if (failedForGood.length > 0 && close.kind === 'complete' && (!disposal || disposal.outcome.kind === 'complete')) {
    problems.push(`session home ${failedForGood.join(', ')} failed to release and neither the close nor the instance's dispose reported it`);
  }
  return problems;
}

/** The frames Codex received from the cut on, with the settings each carried: a failing schedule's trace. */
export function traceAfterCut(observation: Observation): string {
  return observation.log.flatMap((event) => {
    if (event.seq < observation.cutSeq) return [];
    if (event.kind === 'received') {
      const keys = settingKeys(event.params);
      return [`${event.method}@${event.generation}${keys.length ? `[${keys.join(',')}]` : ''}`];
    }
    if (event.kind === 'turn') return [`${event.ended ? 'ended' : 'started'} ${event.turnId}`];
    return event.kind === 'exited' ? [`exit@${event.generation}`] : [];
  }).join(' → ');
}
