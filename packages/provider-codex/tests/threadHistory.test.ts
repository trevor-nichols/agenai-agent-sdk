// ------------------------------------------------------------------------------------------------
//                threadHistory.test.ts - Codex branch-history verification - Dependencies: threadHistory
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import {
  parseCodexThreadHistory,
  parseCodexForkedThreadIdentity,
  verifyCodexThreadBranch,
} from "../src/node/threadHistory.js";

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

function sourceHistory() {
  return parseCodexThreadHistory({
    thread: {
      id: "source",
      sessionId: "native-session",
      forkedFromId: null,
      turns: [
        { id: "turn-1", status: "completed" },
        { id: "turn-2", status: "completed" },
        { id: "turn-3", status: "failed" },
      ],
    },
  });
}

function childHistory() {
  return parseCodexThreadHistory({
    thread: {
      id: "child",
      sessionId: "child-session",
      forkedFromId: "source",
      turns: [
        { id: "turn-1", status: "completed" },
        { id: "turn-2", status: "completed" },
      ],
    },
  });
}

// ------------------------------------------------------------------------------------------------
//                Verification
// ------------------------------------------------------------------------------------------------

test("Codex branch verification accepts an exact inclusive completed-turn prefix", () => {
  const source = sourceHistory();
  assert.doesNotThrow(() =>
    verifyCodexThreadBranch({
      sourceBefore: source,
      sourceAfter: sourceHistory(),
      child: childHistory(),
      historyAnchor: "turn-2",
      forkResult: { threadId: "child", sessionId: "child-session" },
    }),
  );
});

test("Codex branch verification rejects source mutation and malformed child history", () => {
  const source = sourceHistory();
  const changedSource = parseCodexThreadHistory({
    thread: {
      id: "source",
      sessionId: "native-session",
      forkedFromId: null,
      turns: [{ id: "turn-1", status: "completed" }],
    },
  });
  assert.throws(
    () =>
      verifyCodexThreadBranch({
        sourceBefore: source,
        sourceAfter: changedSource,
        child: childHistory(),
        historyAnchor: "turn-2",
        forkResult: { threadId: "child", sessionId: "child-session" },
      }),
    /source thread changed/,
  );

  const trailingChild = parseCodexThreadHistory({
    thread: {
      id: "child",
      sessionId: "child-session",
      forkedFromId: "source",
      turns: source.turns,
    },
  });
  assert.throws(
    () =>
      verifyCodexThreadBranch({
        sourceBefore: source,
        sourceAfter: sourceHistory(),
        child: trailingChild,
        historyAnchor: "turn-2",
        forkResult: { threadId: "child", sessionId: "child-session" },
      }),
    /does not end at the requested turn/,
  );
});

test("Codex fork identity comes from its response and must match the child readback", () => {
  const source = sourceHistory();
  const forkResult = parseCodexForkedThreadIdentity({ thread: { id: "child", sessionId: "child-session" } });
  const input = { sourceBefore: source, sourceAfter: source, child: childHistory(), historyAnchor: "turn-2", forkResult };
  assert.deepEqual(forkResult, { threadId: "child", sessionId: "child-session" });
  assert.doesNotThrow(() => verifyCodexThreadBranch(input));
  assert.throws(() => verifyCodexThreadBranch({ ...input, child: { ...input.child, sessionId: "foreign-session" } }), /different session ids/u);
  assert.throws(() => verifyCodexThreadBranch({ ...input, child: { ...input.child, threadId: "foreign-thread" } }), /different thread ids/u);
  assert.throws(() => verifyCodexThreadBranch({ ...input, child: { ...input.child, forkedFromId: "foreign-source" } }), /requested source thread/u);
  assert.throws(() => parseCodexForkedThreadIdentity({ thread: { id: "child" } }), /forked session id is missing/u);
  assert.throws(() => parseCodexForkedThreadIdentity({ thread: { id: "child", sessionId: {} } }), /forked session id is missing/u);
});

test("Codex thread history rejects duplicate ids and missing full history", () => {
  assert.throws(
    () =>
      parseCodexThreadHistory({
        thread: {
          id: "source",
          sessionId: "native-session",
          turns: [
            { id: "same", status: "completed" },
            { id: "same", status: "completed" },
          ],
        },
      }),
    /duplicate turn id/,
  );
  assert.throws(
    () =>
      parseCodexThreadHistory({
        thread: { id: "source", sessionId: "native-session" },
      }),
    /missing full turn history/,
  );
});
