// ------------------------------------------------------------------------------------------------
//                accountQuotaCompleteness.test.ts - Codex 0.167.2's quota read as it sends it - Dependencies: codexHarness, accountQuotaNativeServer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE as fixture, createCodexAccountQuotaNativeServer as nativeServer } from './support/accountQuotaNativeServer.js';
import { createCodexTestInstance } from './support/codexHarness.js';

const signal = new AbortController().signal;
const ACCOUNT_ID = 'account-synthetic-0167';
const MODEL_SLUG = 'gpt-synthetic-normal-model';
const UPSELL = { banner_title: 'Synthetic upsell banner', cta_url: 'https://example.invalid/upgrade' };

type NativeSnapshot = Record<string, unknown>;
type NativeRead = Record<string, unknown> & { rateLimits: NativeSnapshot; rateLimitsByLimitId: Record<string, NativeSnapshot> };

/** The recorded full read as codex-cli 0.167.2 serializes it: every field of the response and of each snapshot, null or not. */
function codex0167Read(change: (read: NativeRead) => void = () => undefined): CodexJsonObject {
  const read = structuredClone(fixture.examples.full) as unknown as NativeRead;
  Object.assign(read, { ordinaryUsageAllowed: null, accountId: ACCOUNT_ID, rateLimitUpsell: UPSELL });
  const snapshots = [read.rateLimits, ...Object.values(read.rateLimitsByLimitId)];
  for (const snapshot of snapshots) snapshot.normalModelSlug = null;
  read.rateLimitsByLimitId['synthetic-model-pool']!.normalModelSlug = MODEL_SLUG;
  change(read);
  return read as unknown as CodexJsonObject;
}

function onPlan(planType: string) {
  return (read: NativeRead) => {
    for (const snapshot of [read.rateLimits, ...Object.values(read.rateLimitsByLimitId)]) snapshot.planType = planType;
  };
}

test('a quota read as Codex 0.167.2 sends it is complete, names no plan Codex leaves unnamed, and carries no account id, banner or model slug', async (t) => {
  const cases = [
    ['every field Codex 0.167.2 sends', codex0167Read(), 'complete', 'Pro'],
    ['its promax plan', codex0167Read(onPlan('promax')), 'complete', undefined],
    ['its sci plan', codex0167Read(onPlan('sci')), 'complete', undefined],
    ['its sci_plus plan', codex0167Read(onPlan('sci_plus')), 'complete', undefined],
    ['a field Codex 0.167.2 does not send', codex0167Read((read) => { read.rateLimitsPolicy = 'rolling'; }), 'partial', 'Pro'],
  ] as const;
  for (const [name, read, completeness, planLabel] of cases) {
    await t.test(name, async (sub) => {
      const server = nativeServer({ read: async () => read });
      const harness = await createCodexTestInstance({ processes: [server.process] });
      sub.after(() => harness.dispose());
      const port = harness.instance.accountQuota;
      const snapshot = port.kind === 'query_and_observe' ? await port.query({ signal }) : assert.fail('Expected a supported quota port.');
      assert(snapshot.state === 'available');
      assert.deepEqual([snapshot.completeness, snapshot.planLabel], [completeness, planLabel]);
      assert.deepEqual(snapshot.windows.map((window) => window.applicability.kind), ['account', 'unknown', 'unknown', 'unknown']);
      const published = JSON.stringify(snapshot);
      for (const uncarried of [ACCOUNT_ID, MODEL_SLUG, UPSELL.banner_title, UPSELL.cta_url]) assert.equal(published.includes(uncarried), false, uncarried);
    });
  }
});
