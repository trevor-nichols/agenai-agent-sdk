// ------------------------------------------------------------------------------------------------
//                disposalPublicModel.ts - Item 7 as the application sees close() and dispose(): each event judged as it comes, deadlines exact (reviews 32 A, 42 A)
// ------------------------------------------------------------------------------------------------

import { PUBLIC_DEADLINES, type PublicEvent, type PutBackFate } from './disposalPublic.js';

const CLOSE_EXCEEDED = 'opencode_close_deadline_exceeded';
const DISPOSE_EXCEEDED = 'opencode_instance_dispose_deadline_exceeded';
const UNCONFIRMED = 'opencode_setting_unconfirmed';
const FINAL = new Set(['opencode_settings_not_restored', 'opencode_settings_restored_late']);
const disposal = (call: string) => call.startsWith('dispose');

/**
 * Item 7's judge, told each event as it happens: the violations that event shows. A close attempt starts when close is
 * asked with none running. A caller that aborts returns AbortError and the shared attempt keeps running. Each other
 * call that joins it returns its one outcome: success once OpenCode settled the
 * put-back, or its deadline's failure exactly at the attempt's start plus the model's close deadline, only with the
 * put-back still open. Each disposal returns success only with nothing open and no server alive, or its deadline's
 * failure exactly at its own start plus the model's disposal deadline, only with something open; one asked from inside
 * disposal's own abort joins that attempt, which aborts what it holds once. Unconfirmed is told only at a deadline the
 * open put-back outlived, a final outcome once, a refusal's only after OpenCode refused. At the end, disposal again
 * succeeds, no server is alive, and nothing opens again.
 */
export function createPublicJudge(fate: PutBackFate): (event: PublicEvent) => readonly string[] {
  let [answered, applied, attempt, outcome] = [false, false, undefined as { start: number; calls: Set<string> } | undefined, undefined as string | undefined];
  const asked = new Map<string, number>();
  const attempts = new Map<string, { start: number; calls: Set<string> }>();
  const deadlines: number[] = [];
  const finals: string[] = [];
  const settled = () => answered || (fate === 'reset' && applied);
  let [index, aborts] = [-1, 0];
  return (event) => {
    index += 1;
    const violations: string[] = [];
    const at = `#${index} ${event.type}`;
    if (event.type === 'aborted' && (aborts += 1) > 1) violations.push(`${at} disposal aborted what it holds again: a call from its abort began another attempt`);
    else if (event.type === 'answered') answered = true;
    else if (event.type === 'step' && event.step === 'answer') applied = true;
    else if (event.type === 'asked') {
      asked.set(event.call, event.at);
      // Disposal closes the session itself when no close attempt runs: an attempt of its own, with close's deadline.
      if (disposal(event.call) && !attempt && outcome !== 'resolved') deadlines.push(event.at + PUBLIC_DEADLINES.close);
      if (disposal(event.call)) return violations;
      if (!attempt) {
        attempt = { start: event.at, calls: new Set() };
        deadlines.push(event.at + PUBLIC_DEADLINES.close);
      }
      attempt.calls.add(event.call);
      attempts.set(event.call, attempt);
    } else if (event.type === 'returned') {
      if (event.call === 'close with a signal') {
        if (event.outcome !== 'AbortError' || event.at !== event.started) {
          violations.push(`${at} ${event.call} returned ${event.outcome} at ${event.at} after abort at ${event.started}`);
        }
        return violations;
      }
      if (disposal(event.call)) {
        const deadline = event.started + PUBLIC_DEADLINES.dispose;
        if (event.outcome === 'resolved' && !settled()) violations.push(`${at} ${event.call} succeeded with the put-back open`);
        else if (event.outcome === 'resolved' && event.alive.length > 0) violations.push(`${at} ${event.call} succeeded with OpenCode ${event.alive.join(', ')} alive`);
        else if (event.outcome === DISPOSE_EXCEEDED && event.at !== deadline) violations.push(`${at} ${event.call} failed at ${event.at}, its deadline ${deadline}`);
        else if (event.outcome === DISPOSE_EXCEEDED && settled() && event.alive.length === 0) violations.push(`${at} ${event.call} failed with nothing open`);
        else if (event.outcome !== 'resolved' && event.outcome !== DISPOSE_EXCEEDED) violations.push(`${at} ${event.call} returned ${event.outcome}`);
        return violations;
      }
      const own = attempts.get(event.call);
      if (own === attempt && attempt) {
        outcome = event.outcome;
        attempt = undefined;
      }
      if (own && event.outcome !== outcome) violations.push(`${at} ${event.call} returned ${event.outcome}, its attempt ${outcome}`);
      const deadline = (own?.start ?? event.started) + PUBLIC_DEADLINES.close;
      if (event.outcome === 'resolved' && !settled()) violations.push(`${at} ${event.call} succeeded with the put-back open`);
      else if (event.outcome === CLOSE_EXCEEDED && event.at !== deadline) violations.push(`${at} ${event.call} failed at ${event.at}, its attempt's deadline ${deadline}`);
      else if (event.outcome === CLOSE_EXCEEDED && answered) violations.push(`${at} ${event.call} failed after OpenCode answered`);
      else if (event.outcome !== 'resolved' && event.outcome !== CLOSE_EXCEEDED) violations.push(`${at} ${event.call} returned ${event.outcome}`);
    } else if (event.type === 'report') {
      if (event.code === UNCONFIRMED && (answered || !deadlines.some((deadline) => deadline <= event.at))) violations.push(`${at} unconfirmed with no deadline outlived`);
      if (FINAL.has(event.code)) finals.push(event.code);
      if (event.code === 'opencode_settings_not_restored' && !(fate === 'refused' && answered)) violations.push(`${at} not restored, though OpenCode refused nothing`);
      if (finals.length > 1) violations.push(`${at} a second outcome ${JSON.stringify(finals)}`);
    } else if (event.type === 'quiet') {
      for (const call of event.pending) {
        const start = disposal(call) ? asked.get(call)! : attempts.get(call)?.start;
        const deadline = start === undefined ? undefined : start + (disposal(call) ? PUBLIC_DEADLINES.dispose : PUBLIC_DEADLINES.close);
        if (deadline !== undefined && event.at >= deadline) violations.push(`${at} ${call} still pending at ${event.at}, past its deadline ${deadline}`);
      }
    } else if (event.type === 'end') {
      if (event.again !== 'resolved') violations.push(`${at} disposal again returned ${event.again}`);
      if (event.alive.length > 0) violations.push(`${at} OpenCode ${event.alive.join(', ')} alive after disposal`);
      if (event.reopened === 'opened') violations.push(`${at} a session opened after disposal`);
    }
    return violations;
  };
}

