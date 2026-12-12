// ------------------------------------------------------------------------------------------------
//                accountQuotaAllowance.test.ts - Codex's verdict on included usage in quota - Dependencies: codexHarness, accountQuotaNativeServer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentAccountQuotaAllowance } from '@agen-ai/agent-protocol';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE as fixture, createCodexAccountQuotaNativeServer as nativeServer } from './support/accountQuotaNativeServer.js';
import { createCodexTestInstance } from './support/codexHarness.js';

const signal = new AbortController().signal;

/** Codex's read of its one pool at `usedPercent`, with `ordinaryUsageAllowed` as Codex 0.167.2 sends it, or without it. */
function rateLimitsRead(usedPercent: number, ordinaryUsageAllowed: boolean | null | 'absent'): CodexJsonObject {
  const read = structuredClone(fixture.examples.noMultiPool) as Record<string, unknown> & { rateLimits: { primary: { usedPercent: number } } };
  read.rateLimits.primary.usedPercent = usedPercent;
  if (ordinaryUsageAllowed !== 'absent') read.ordinaryUsageAllowed = ordinaryUsageAllowed;
  return read as unknown as CodexJsonObject;
}

test("Codex's ordinaryUsageAllowed decides the included allowance; its percentages never do, and without it the allowance stays unknown", async (t) => {
  const cases: readonly (readonly [string, CodexJsonObject, AgentAccountQuotaAllowance['included']])[] = [
    ['Codex allows ordinary usage past 100%', rateLimitsRead(125, true), 'allowed'],
    ['Codex blocks ordinary usage at 0%', rateLimitsRead(0, false), 'exhausted'],
    ['Codex reports the permission unavailable', rateLimitsRead(100, null), 'unknown'],
    ['a Codex that does not send the permission', rateLimitsRead(100, 'absent'), 'unknown'],
  ];
  for (const [name, read, included] of cases) {
    await t.test(name, async (sub) => {
      const server = nativeServer({ read: async () => read });
      const harness = await createCodexTestInstance({ processes: [server.process] });
      sub.after(() => harness.dispose());
      const port = harness.instance.accountQuota;
      assert.equal(port.kind, 'query_and_observe');
      const snapshot = port.kind === 'query_and_observe' ? await port.query({ signal }) : undefined;
      assert(snapshot?.state === 'available');
      assert.deepEqual(snapshot.allowance, { included, extra: 'unknown', reserve: 'unknown' });
      assert.equal(snapshot.completeness, 'complete');
      const usedPercent = (read.rateLimits as { primary: { usedPercent: number } }).primary.usedPercent;
      assert.deepEqual(snapshot.windows.map((window) => window.measurement), [{ kind: 'percentage', usedPercent }]);
    });
  }
});
