// ------------------------------------------------------------------------------------------------
//                threadHistory.ts - Bounded Codex branch-history verification
// ------------------------------------------------------------------------------------------------

import { codexTurnStatus, type CodexTurnStatus } from "./nativeTolerance.js";
import { codexIdString, codexRecord } from "./protocol.js";

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CodexThreadHistorySnapshot {
  readonly threadId: string;
  readonly sessionId: string;
  readonly forkedFromId: string | null;
  readonly turns: readonly Readonly<{
    id: string;
    status: CodexTurnStatus;
  }>[];
}

// ------------------------------------------------------------------------------------------------
//                Parsing And Verification
// ------------------------------------------------------------------------------------------------

const CODEX_THREAD_ID_MAX_LENGTH = 160;
const CODEX_THREAD_HISTORY_MAX_TURNS = 10_000;

function boundedId(value: unknown, fieldName: string): string {
  const id = codexIdString(value);
  if (!id) throw new Error(`Codex ${fieldName} is missing.`);
  if (Array.from(id).length > CODEX_THREAD_ID_MAX_LENGTH) {
    throw new RangeError(
      `Codex ${fieldName} exceeds ${CODEX_THREAD_ID_MAX_LENGTH} characters.`,
    );
  }
  return id;
}

export function parseCodexThreadHistory(
  value: unknown,
): CodexThreadHistorySnapshot {
  const thread = codexRecord(codexRecord(value).thread);
  const rawTurns = thread.turns;
  if (!Array.isArray(rawTurns)) {
    throw new Error("Codex thread/read response is missing full turn history.");
  }
  if (rawTurns.length > CODEX_THREAD_HISTORY_MAX_TURNS) {
    throw new RangeError(
      `Codex thread history exceeds ${CODEX_THREAD_HISTORY_MAX_TURNS} turns.`,
    );
  }

  const seenTurnIds = new Set<string>();
  const turns = rawTurns.map((value, index) => {
    const turn = codexRecord(value);
    const id = boundedId(turn.id, `turn ${index} id`);
    if (seenTurnIds.has(id)) {
      throw new Error(`Codex thread history contains duplicate turn id ${id}.`);
    }
    seenTurnIds.add(id);
    return Object.freeze({ id, status: codexTurnStatus(turn.status) });
  });

  return Object.freeze({
    threadId: boundedId(thread.id, "thread id"),
    sessionId: boundedId(thread.sessionId, "session id"),
    forkedFromId: thread.forkedFromId
      ? boundedId(thread.forkedFromId, "fork source id")
      : null,
    turns: Object.freeze(turns),
  });
}

export function parseCodexForkedThreadIdentity(
  value: unknown,
): Readonly<Pick<CodexThreadHistorySnapshot, "threadId" | "sessionId">> {
  const thread = codexRecord(codexRecord(value).thread);
  return Object.freeze({
    threadId: boundedId(thread.id, "forked thread id"),
    sessionId: boundedId(thread.sessionId, "forked session id"),
  });
}

export function verifyCodexThreadBranch(input: {
  readonly sourceBefore: CodexThreadHistorySnapshot;
  readonly sourceAfter: CodexThreadHistorySnapshot;
  readonly child: CodexThreadHistorySnapshot;
  readonly historyAnchor: string;
  readonly forkResult: Readonly<Pick<CodexThreadHistorySnapshot, "threadId" | "sessionId">>;
}): void {
  if (
    JSON.stringify(input.sourceAfter) !== JSON.stringify(input.sourceBefore)
  ) {
    throw new Error("Codex source thread changed while branching.");
  }
  if (input.child.threadId !== input.forkResult.threadId) {
    throw new Error(
      "Codex fork response and child read returned different thread ids.",
    );
  }
  if (input.child.threadId === input.sourceBefore.threadId) {
    throw new Error("Codex fork reused the source thread id.");
  }
  if (input.child.forkedFromId !== input.sourceBefore.threadId) {
    throw new Error(
      "Codex child does not identify the requested source thread.",
    );
  }
  // A root fork has its own live session identity; lineage is verified above.
  if (input.child.sessionId !== input.forkResult.sessionId) {
    throw new Error(
      "Codex fork response and child read returned different session ids.",
    );
  }

  const anchorIndex = input.sourceBefore.turns.findIndex(
    (turn) => turn.id === input.historyAnchor,
  );
  if (anchorIndex < 0) {
    throw new Error(
      "Codex branch history anchor is absent from the source thread.",
    );
  }
  if (input.sourceBefore.turns[anchorIndex]?.status !== "completed") {
    throw new Error("Codex branch history anchor is not a completed turn.");
  }
  const expectedTurns = input.sourceBefore.turns.slice(0, anchorIndex + 1);
  if (JSON.stringify(input.child.turns) !== JSON.stringify(expectedTurns)) {
    throw new Error("Codex child history does not end at the requested turn.");
  }
}
