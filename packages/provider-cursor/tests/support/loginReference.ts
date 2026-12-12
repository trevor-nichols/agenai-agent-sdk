export const loginEvents = ['acquire', 'next', 'return', 'progress', 'mint', 'success', 'refusal',
  'startAbort', 'cancel', 'join', 'cancelAbort', 'deadline', 'retry', 'staleCancel'] as const;
export type LoginEvent = typeof loginEvents[number];
type Terminal = 'completed' | 'failed' | 'canceled' | 'expired';
export type Read = 'waiting' | 'done' | 'awaiting_user' | Terminal | 'rejected';
export type Receipt = 'waiting' | 'accepted' | 'completed' | 'canceled' | 'cursor_login_unknown' | 'rejected';
export type LoginObservation = { stopped: boolean; reads: Read[]; receipts: Receipt[] };

const answers = ['success', 'refusal'] as const;
const stops = ['startAbort', 'deadline', 'cancel', 'join', 'return'] as const;
const answered = (trace: readonly LoginEvent[]) => answers.some(event => trace.includes(event));

function allowed(trace: readonly LoginEvent[], event: LoginEvent) {
  const retry = trace.indexOf('retry');
  const current = trace.slice(retry + 1);
  if (event === 'retry') {
    return retry < 0 && answered(current) && current.includes('next');
  }
  if (event === 'staleCancel') return retry >= 0 && !current.includes(event);
  if (event === 'next') return current.includes('acquire') && current.filter(step => step === 'next').length < 2;
  if (current.includes(event)) return false;
  if (event === 'return') return current.includes('acquire');
  if (event === 'cancelAbort') return current.includes('cancel');
  if (event === 'mint') return !answered(current) && !stops.some(stop => current.includes(stop));
  return !([...answers, 'progress'] as readonly LoginEvent[]).includes(event) || !answered(current);
}

export function* enumerateLoginOrders(events: readonly LoginEvent[], depth: number,
  trace: readonly LoginEvent[] = []): Generator<readonly LoginEvent[]> {
  const possible = depth ? events.filter(event => allowed(trace, event)) : [];
  if (possible.length === 0) {
    yield trace;
    return;
  }
  for (const event of possible) yield* enumerateLoginOrders(events, depth - 1, [...trace, event]);
}

// Project observations from the published history. A read owns its ordinal in that history;
// reader and cancel ownership are modeled independently of how the implementation wakes them.
export function loginReference() {
  const attempts: {
    view: LoginObservation;
    progress: boolean;
    departed: boolean;
    minted: boolean;
    stop?: 'canceled' | 'expired';
    terminal?: Terminal;
    cancel?: number;
    reported: boolean;
  }[] = [];
  const diagnostics: { attempt: number; code: string }[] = [];
  const append = () => {
    const attempt: typeof attempts[number] = {
      view: { stopped: false, reads: [], receipts: [] },
      progress: false, departed: false, minted: false, reported: false,
    };
    attempts.push(attempt);
    return attempt;
  };
  let attempt = append();

  function step(event: LoginEvent) {
    if (event === 'retry') { attempt = append(); return; }
    const { view } = attempt;
    const delivered = () => attempt.terminal !== undefined && view.reads.includes(attempt.terminal);
    const stop = (reason: 'canceled' | 'expired') => {
      if (!attempt.terminal) {
        attempt.stop ??= reason;
        view.stopped = true;
      }
    };
    if (event === 'progress' && !attempt.stop && !attempt.departed) attempt.progress = true;
    if (event === 'mint') attempt.minted = true;
    if (event === 'next') view.reads.push('waiting');
    if (event === 'return' && !delivered()) { attempt.departed = true; stop('canceled'); }
    if (event === 'startAbort') {
      if (!delivered() && !view.reads.includes('waiting')) attempt.departed = true;
      stop('canceled');
    }
    if (event === 'deadline') stop('expired');
    if (event === 'cancel' || event === 'join' || event === 'staleCancel') {
      if (event === 'cancel') attempt.cancel = view.receipts.length;
      if (event === 'staleCancel' || attempt.terminal) view.receipts.push('cursor_login_unknown');
      else { view.receipts.push('waiting'); stop('canceled'); }
    }
    if (event === 'cancelAbort' && attempt.cancel !== undefined && view.receipts[attempt.cancel] === 'waiting') {
      view.receipts[attempt.cancel] = 'accepted';
    }
    if (event === 'success' || event === 'refusal') {
      attempt.terminal = !attempt.minted && attempt.stop ? attempt.stop : event === 'success' ? 'completed' : 'failed';
    }

    const terminal = attempt.terminal;
    const history: Read[] = [...(attempt.progress ? ['awaiting_user' as const] : []), ...(terminal ? [terminal] : [])];
    for (const [index, read] of view.reads.entries()) if (read === 'waiting') {
      view.reads[index] = attempt.departed ? 'done' : history[index] ?? (terminal ? 'done' : 'waiting');
    }
    if (!terminal) return;
    for (const [index, receipt] of view.receipts.entries()) if (receipt === 'waiting') {
      view.receipts[index] = 'completed';
    }
    // The report carries the attempt's own outcome.
    if (attempt.departed && !attempt.reported && !delivered()) {
      diagnostics.push({ attempt: attempts.length - 1, code: `cursor_unawaited_call_${terminal}` });
      attempt.reported = true;
    }
  }

  // Item 7 assigns the attempt's outcome to its reader, including before it
  // calls next(). Only departure passes that responsibility to diagnostics.
  // Cancel receipts acknowledge the cancel command and carry no login outcome.
  function deliveryCounts(observed: { attempts: LoginObservation[]; diagnostics: typeof diagnostics }) {
    return observed.attempts.map((view, index) => view.reads.filter(read =>
      read === 'completed' || read === 'failed' || read === 'canceled' || read === 'expired').length
      + observed.diagnostics.filter(entry => entry.attempt === index).length);
  }

  const observe = () => ({ attempts: attempts.map(({ view }) => view), diagnostics });
  const requiredDeliveries = () => attempts.map(({ terminal, departed, progress, view }) =>
    terminal !== undefined && (departed || view.reads.length > Number(progress)) ? 1 : 0);
  return { step, observe, deliveryCounts, requiredDeliveries };
}
