// ------------------------------------------------------------------------------------------------
//                cutPointCases.ts - Every cut of a recorded Codex turn, ended by every exit, and what each published wrong - Dependencies: cutPointPlay, cutPointModel
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexRecordedTurn } from '../../src/testing/index.js';
import { EXIT_KINDS, cutScript, nativeMessages, playCut, type CutRun, type CutScript, type ExitKind } from './cutPointPlay.js';
import { carriedDetails, expectedDetails, expectedTexts, nativeTurn, publishedTurn } from './cutPointModel.js';
import { instanceCredentials, withRawPlantingInstance } from './displayPlanting.js';

/** The native events of each recorded turn the tests replay; each is cut after every one of them. */
export const RECORDED_CUT_EVENTS: Readonly<Record<string, number>> = {
  'native-subagent-turn': 28,
  'file-change-turn': 86,
  'runtime-events approval': 22,
  'runtime-events question': 3,
};

/**
 * How the published turn differs from what Codex sent up to the cut and what its exit must publish. A cancel ends the
 * reader at its abort, whatever Codex sent: what it read before is checked as far as it goes, and after the abort it
 * receives at most the one pull already answered, then the abort.
 */
export function cutProblems(run: CutRun, exit: ExitKind, workingDirectory: string): string[] {
  const events: AgentEvent[] = run.outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []));
  const native = nativeTurn(run.native);
  const published = publishedTurn(events);
  const problems: string[] = [];
  const canceled = exit === 'cancel';
  const starts = events.filter(({ type }) => type === 'turn.started').length;
  if (canceled ? starts > 1 : starts !== 1) problems.push(`published ${starts} turn starts`);
  const expected = expectedTexts(native, exit, run.threadId, instanceCredentials());
  for (const key of new Set([...expected.keys(), ...published.texts.keys()])) {
    const sent = expected.get(key) ?? '';
    const shown = published.texts.get(key) ?? '';
    if (canceled ? !sent.startsWith(shown) : sent !== shown) {
      problems.push(`text ${key}: published ${JSON.stringify(shown)}, Codex sent ${JSON.stringify(sent)}`);
    }
  }
  const closed = new Set<string>();
  const requests = new Set<string>();
  for (const event of events) {
    if (event.type === 'request.opened' && event.payload.request.requestId !== run.answered) requests.add(event.payload.request.requestId);
    if (event.type === 'request.unavailable') requests.delete(event.payload.requestId);
    if (event.type === 'content.delta' && closed.has(event.payload.itemId)) problems.push(`text of ${event.providerRefs?.itemId} after its item closed`);
    if ((event.type === 'item.completed' || event.type === 'item.updated') && ['completed', 'failed', 'canceled'].includes(event.payload.status)) {
      if (closed.has(event.payload.itemId)) problems.push(`item ${event.providerRefs?.itemId} closed more than once`);
      closed.add(event.payload.itemId);
    }
  }
  if (requests.size > 0 && !canceled) problems.push(`requests left open: ${JSON.stringify([...requests])}`);
  for (const [id, { item, completed }] of native.items) {
    const last = published.items.get(id);
    if (last === undefined) {
      if (item.type !== 'subAgentActivity' && !canceled) problems.push(`missing item ${id}`);
      continue;
    }
    if (last.snapshot.status === 'completed' && !completed) problems.push(`${id} completed without Codex completing it`);
    if (canceled) continue;
    const details = expectedDetails(item, workingDirectory);
    const carried = carriedDetails(last.snapshot, details);
    if (!isDeepStrictEqual(carried, details)) problems.push(`details of ${id}: ${JSON.stringify(carried)}, Codex sent ${JSON.stringify(details)}`);
    if (completed && !last.closed && native.parts.some((part) => part.item === id)) problems.push(`${id} still open after Codex completed it`);
  }
  if (canceled) {
    if ((run.afterCancel ?? 0) > 1) problems.push(`received ${run.afterCancel} outputs after the abort`);
    // The reader that took Codex's terminal before its abort ends there; otherwise the abort ends it.
    const terminal = events.at(-1)?.type === 'turn.completed';
    if (run.error === undefined ? !terminal : !/abort/u.test(String(run.error))) problems.push(`cancel ended with ${String(run.error ?? events.at(-1)?.type)}`);
    return problems;
  }
  const mainEnded = native.ended.has(run.threadId);
  const open = [...published.items].filter(([, item]) => !item.closed).map(([id]) => id).sort();
  const stoppedProcess = (exit === 'crash' || exit === 'close') && !mainEnded;
  const childOpen = stoppedProcess ? [] : [...native.items]
    .filter(([id, item]) => item.thread !== run.threadId && !item.completed && !item.turnEnded && published.items.has(id))
    .map(([id]) => id).sort();
  if (!isDeepStrictEqual(open, childOpen)) problems.push(`items left open: ${JSON.stringify(open)}`);
  if (!isDeepStrictEqual([...published.leftOpen].sort(), childOpen)) problems.push(`left-open diagnostics ${JSON.stringify(published.leftOpen)}, open ${JSON.stringify(childOpen)}`);
  if (!mainEnded && stoppedProcess) {
    if (!/exit|closed/u.test(String(run.error))) problems.push(`${exit} ended with ${String(run.error)}`);
  } else {
    if (run.error !== undefined) problems.push(`failed with ${String(run.error)}`);
    const last = run.outputs.at(-1);
    if (last?.kind !== 'event' || last.event.type !== 'turn.completed') problems.push(`the outputs end with ${last?.kind === 'event' ? last.event.type : last?.kind}, not the terminal`);
  }
  return problems;
}

export interface CutPointReport {
  readonly events: number;
  readonly cases: number;
  readonly failures: readonly string[];
}

/** Plays `turn` cut after each of its native events and ended by each exit, through one planting instance. */
export async function cutPointReport(name: string, turn: CodexRecordedTurn): Promise<CutPointReport> {
  let script: CutScript | undefined;
  return withRawPlantingInstance({ react: (message, codex) => script?.react(message, codex) }, async (codex) => {
    const events = nativeMessages(turn).length;
    const failures: string[] = [];
    let cases = 0;
    for (let cut = 1; cut <= events; cut += 1) {
      for (const exit of EXIT_KINDS) {
        script = cutScript(turn, cut, exit);
        const run = await playCut(codex, script, turn, cut, exit, cases);
        cases += 1;
        failures.push(...cutProblems(run, exit, codex.workingDirectory).map((problem) => `${name} cut ${cut} ${exit}: ${problem}`));
      }
    }
    return { events, cases, failures };
  });
}
