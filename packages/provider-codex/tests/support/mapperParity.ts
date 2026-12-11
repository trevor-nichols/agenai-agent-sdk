// ------------------------------------------------------------------------------------------------
//                mapperParity.ts - What a changed replay must publish and write compared with the recorded one - Dependencies: matrixCases, mapperMatrixRun
// ------------------------------------------------------------------------------------------------

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { UNKNOWN_MARKER, UNKNOWN_VALUE } from './mapperMatrix.js';
import type { MatrixRun, PlayedMatrixTurn } from './mapperMatrixRun.js';
import { parityExcuses, type ParityExcuses } from './mapperParityExcuses.js';
import { asRecordedLeaves, leafCounts, readsAsRecordedJson } from './mapperParityLeaves.js';
import { changesClassification, type MatrixCase } from './matrixCases.js';

export const runLeaves = (run: MatrixRun) => leafCounts(run.turns.map((turn) => turn.published));

export interface Baseline {
  readonly run: MatrixRun;
  readonly leaves: ReadonlyMap<string, number>;
  /** Leaves whose count differs between two identical replays: session ids and nonces, which no change explains. */
  readonly volatile: ReadonlySet<string>;
}

export function baselineOf(run: MatrixRun, again: MatrixRun): Baseline {
  const [leaves, second] = [runLeaves(run), runLeaves(again)];
  const volatile = new Set([...leaves.keys(), ...second.keys()].filter((leaf) => leaves.get(leaf) !== second.get(leaf)));
  return { run, leaves, volatile };
}

export const ended = (turn: PlayedMatrixTurn | undefined) => turn?.failure === undefined && turn?.events.some((event) => event.type === 'turn.completed') === true;

/** The subject an event reports on: its item, request, collaboration node, progress or resource, or else its turn. */
function subjectOf(event: AgentEvent): string {
  const payload = (event.payload ?? {}) as {
    itemId?: string; requestId?: string; request?: { requestId?: string }; node?: { collaborationId?: string };
    progressId?: string; resource?: { resourceId?: string };
  };
  if (payload.itemId !== undefined) return `item ${payload.itemId}`;
  const request = payload.request?.requestId ?? payload.requestId;
  if (request !== undefined) return `request ${request}`;
  if (payload.node?.collaborationId !== undefined) return `collaboration ${payload.node.collaborationId}`;
  if (payload.progressId !== undefined) return `progress ${payload.progressId}`;
  if (payload.resource?.resourceId !== undefined) return `resource ${payload.resource.resourceId}`;
  return 'turn';
}

/** The event types published for each subject of each turn, in order; `exempt` events are left out. */
function sequences(run: MatrixRun, exempt: (turn: PlayedMatrixTurn, turnIndex: number, index: number) => boolean): Map<string, string[]> {
  const bySubject = new Map<string, string[]>();
  run.turns.forEach((turn, turnIndex) => turn.events.forEach((event, index) => {
    if (exempt(turn, turnIndex, index)) return;
    const key = `turn ${turnIndex} ${subjectOf(event)}`;
    bySubject.set(key, [...bySubject.get(key) ?? [], event.type]);
  }));
  return bySubject;
}

function withheldLeaves(matrixCase: MatrixCase, baseline: Baseline, changed: ReadonlyMap<string, number>, excuses: ParityExcuses): string[] {
  const published = asRecordedLeaves(changed, baseline.leaves, matrixCase);
  return [...baseline.leaves].flatMap(([leaf, count]) => {
    const missing = count - (published.get(leaf) ?? 0) - (excuses.leaves.get(leaf) ?? 0);
    return missing > 0 && !baseline.volatile.has(leaf) ? [`${leaf} (${missing} of ${count})`] : [];
  });
}

function changedSequences(matrixCase: MatrixCase, baseline: Baseline, changed: MatrixRun, excuses: ParityExcuses): string[] {
  const unknownKind = matrixCase.kind === 'unknown notification' || matrixCase.kind === 'unknown request';
  // A message of an unknown kind is the provider's to report, not to map: its own events are exempt.
  const exempt = (turn: PlayedMatrixTurn, turnIndex: number, index: number) => (unknownKind && turn.evidence[index]?.source === matrixCase.method)
    || (turnIndex === 0 && excuses.addedEvents.has(index));
  const known = sequences(baseline.run, (_turn, turnIndex, index) => turnIndex === 0 && excuses.withheldEvents.has(index));
  const seen = sequences(changed, exempt);
  return [...new Set([...known.keys(), ...seen.keys()])].flatMap((subject) => {
    const [before, after] = [known.get(subject) ?? [], seen.get(subject) ?? []];
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [`${subject} published ${JSON.stringify(after)} instead of ${JSON.stringify(before)}`];
  });
}

/** Two writes agree when equal, or when the changed one differs only by echoing what the case changed. */
function sameWrite(matrixCase: MatrixCase, known: string | undefined, written: string | undefined): boolean {
  if (known === written) return true;
  return known !== undefined && written !== undefined && matrixCase.answer === undefined && readsAsRecordedJson(written, known, matrixCase);
}

function changedWrites(matrixCase: MatrixCase, baseline: Baseline, changed: MatrixRun): string[] {
  const id = matrixCase.unknownRequestId === undefined ? undefined : JSON.stringify(matrixCase.unknownRequestId);
  const writes = changed.writes.filter((write) => id === undefined || !write.includes(`"id":${id}`));
  const known = baseline.run.writes;
  const at = Array.from({ length: Math.max(writes.length, known.length) }, (_, index) => index).find((index) => !sameWrite(matrixCase, known[index], writes[index]));
  return at === undefined ? [] : [`wrote ${writes[at] ?? 'nothing'} where the recorded replay wrote ${known[at] ?? 'nothing'}`];
}

/** Every request reaches the application, and an approval with every option, the changed decision's own apart. */
function changedRequests(matrixCase: MatrixCase, baseline: Baseline, changed: MatrixRun): string[] {
  const decision = changesClassification(matrixCase) ? /^params\.availableDecisions\.(\d+)(?:\.|$)/u.exec(matrixCase.position!.path.join('.'))?.[1] : undefined;
  return baseline.run.turns.flatMap((turn, index) => turn.requests.flatMap((request) => {
    const offered = changed.turns[index]?.requests.find((candidate) => candidate.requestId === request.requestId);
    if (!offered) return [`request ${request.requestId} never reached the application`];
    if (request.requestKind !== 'approval') return [];
    const options = offered.requestKind === 'approval' ? offered.options : [];
    const same = options.length === request.options.length && request.options.every((option, at) => {
      const seen = JSON.stringify(options[at]);
      return readsAsRecordedJson(seen, JSON.stringify(option), matrixCase) || (index === 0 && String(at) === decision && seen.includes(UNKNOWN_MARKER));
    });
    return same ? [] : [`request ${request.requestId} offered ${JSON.stringify(options.map((option) => option.optionId))}`];
  }));
}

function unknownKindHandling(matrixCase: MatrixCase, changed: MatrixRun, leaves: ReadonlyMap<string, number>): string[] {
  const found: string[] = [];
  if (matrixCase.unknownRequestId !== undefined) {
    const replies = (changed.replies.get(matrixCase.unknownRequestId) ?? []) as { error?: { code?: unknown }; result?: unknown }[];
    if (replies.length !== 1 || replies[0]!.error?.code !== -32601 || 'result' in replies[0]!) found.push(`the unknown request got ${JSON.stringify(replies)}`);
  }
  if ([...leaves.keys()].some((leaf) => leaf.includes(UNKNOWN_VALUE))) found.push('published what the unknown kind carried');
  return found;
}

function unknownStatusSucceeded(matrixCase: MatrixCase, changed: MatrixRun): string[] {
  const path = matrixCase.position?.path.join('.');
  if (!changesClassification(matrixCase) || (path !== 'params.turn.status' && path !== 'params.item.status')) return [];
  const run = changed.turns[0]!;
  const statuses = run.events.flatMap((event, index) => {
    const payload = event.payload as { status?: unknown; outcome?: unknown };
    const changedBy = JSON.stringify(run.evidence[index]?.data ?? null).includes(UNKNOWN_MARKER);
    return changedBy && /^(?:item\.|turn\.completed$)/u.test(event.type) ? [`${event.type}:${String(payload.status ?? payload.outcome)}`] : [];
  });
  const success = statuses.filter((status) => status.startsWith('item.started:') ? !status.endsWith(':in_progress') : status.endsWith(':completed'));
  return success.length > 0 ? [`an unknown status published ${JSON.stringify(success)}`] : [];
}

/** Everything the changed replay withheld, reordered or wrote differently compared with the recorded replay of the same turn. */
export function parityViolations(matrixCase: MatrixCase, baseline: Baseline, changed: MatrixRun): string[] {
  const endings = baseline.run.turns.flatMap((turn, index) => ended(turn) === ended(changed.turns[index])
    ? [] : [`turn ${index} ${ended(turn) ? 'did not end' : 'ended where Codex refused it'}: ${String((changed.turns[index]?.failure as Error | undefined)?.message ?? '')}`]);
  const excuses = parityExcuses(matrixCase, baseline.run.turns[0], changed.turns[0]);
  const leaves = runLeaves(changed);
  const withheld = withheldLeaves(matrixCase, baseline, leaves, excuses);
  return [
    ...endings,
    ...withheld.length > 0 ? [`withheld ${JSON.stringify(withheld.slice(0, 6))}`] : [],
    ...changedSequences(matrixCase, baseline, changed, excuses).slice(0, 4),
    ...changedRequests(matrixCase, baseline, changed),
    ...changedWrites(matrixCase, baseline, changed),
    ...matrixCase.kind === 'unknown notification' || matrixCase.kind === 'unknown request' ? unknownKindHandling(matrixCase, changed, leaves) : [],
    ...unknownStatusSucceeded(matrixCase, changed),
  ];
}
