// ------------------------------------------------------------------------------------------------
//                displayPolicyIdentity.test.ts - A display policy never decides an identifier (checklist 6)
// ------------------------------------------------------------------------------------------------
// The display policy sees display text only: never an identifier, reference, digest, protocol value or
// catalog option id. Under a policy that refuses every value (returns undefined) and one that throws on
// every value, every recording's turns complete as they do without a policy, every identifier is
// byte-identical, every request opens with Claude Code's ids, and every catalog option is still listed
// and selectable, with the fixed content-free label where its label was refused.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession } from './support/harness.js';
import { pool } from './support/credentialRuns.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_SUITE_MS, replayFixture, timerFailures, type ReplayResult } from './support/replay.js';

const POLICIES = {
  refusing: () => undefined,
  throwing: () => { throw new Error('policy failure'); },
} as const;

/** Identifier fields; a plan artifact's id is derived from the plan text it publishes, so it is not one of Claude's ids. */
const IDENTIFIER = /(?:Id|Ids)$|^historyAnchor$/u;

function identifiers(result: ReplayResult): string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string) => {
    // Usage observations carry a per-run nonce of the provider's own.
    if (typeof value === 'string') { if (IDENTIFIER.test(key) && key !== 'artifactId') found.push(`${key}=${value.replace(/:[0-9a-f]{16}(?=:|$)/gu, ':<run>')}`); return; }
    if (Array.isArray(value)) for (const entry of value) walk(entry, key);
    else if (value !== null && typeof value === 'object') for (const [name, entry] of Object.entries(value)) walk(entry, name);
  };
  walk(result.outputs, '');
  return found.sort();
}

const outcomes = (result: ReplayResult) => (result.outputs as readonly { event?: { type: string; payload: { outcome?: string } } }[])
  .filter((output) => output.event?.type === 'turn.completed').map((output) => output.event!.payload.outcome);

test('under a refusing and a throwing display policy every recording\'s turns complete with byte-identical ids and requests', { timeout: REPLAY_SUITE_MS }, async () => {
  const names = listClaudeCodeFixtures();
  const fixtures = new Map(names.map((name) => [name, producible(loadClaudeCodeFixture(name))]));
  const run = (name: string, displayPolicy?: () => undefined) =>
    replayFixture(structuredClone(fixtures.get(name)!), displayPolicy ? { displayPolicy } : {}, { program: replayProgram(fixtures.get(name)!) });
  const failures: string[] = [];
  let [turns, requests] = [0, 0];
  await pool(names, 6, async (name) => {
    const baseline = await run(name);
    turns += outcomes(baseline).length;
    requests += baseline.requests.length;
    for (const [label, policy] of Object.entries(POLICIES)) {
      const result = await run(name, policy as () => undefined);
      const at = `${name} under the ${label} policy`;
      const timers = timerFailures(at, { baseline, policy: result });
      if (timers.length > 0) { failures.push(...timers); continue; }
      if (result.errors.length > baseline.errors.length) failures.push(`${at}: ${String((result.errors.at(-1) as Error)?.message).slice(0, 160)}`);
      if (JSON.stringify(outcomes(result)) !== JSON.stringify(outcomes(baseline))) failures.push(`${at}: outcomes ${outcomes(result).join(',')}`);
      const requests = (replay: ReplayResult) => replay.requests.map((request) => `${request.requestKind}:${request.requestId}`);
      if (JSON.stringify(requests(result)) !== JSON.stringify(requests(baseline))) failures.push(`${at}: requests ${requests(result).join(',')}`);
      const [shown, plain] = [identifiers(result), identifiers(baseline)];
      const missing = plain.filter((id) => !shown.includes(id));
      const added = shown.filter((id) => !plain.includes(id));
      if (missing.length > 0 || added.length > 0) failures.push(`${at}: identifiers ${[...missing.map((id) => `-${id}`), ...added.map((id) => `+${id}`)].slice(0, 6).join(' ')}`);
    }
  });
  assert.deepEqual(failures, []);
  assert.ok(turns >= names.length && requests > 10, `${turns} turns and ${requests} requests replayed`);
});

type Field = { key: string; revision: number; options: { optionId: string; label: string }[] };
type Catalog = { revision: number; fields: Field[] };

test('under a refusing and a throwing display policy every catalog option is listed with its id and selectable', { timeout: 60_000 }, async (t) => {
  const catalog = async (policy?: () => undefined) => {
    const { instance, directory, sdk } = await openTestInstance(t, ['config', 'structured-output'], policy ? { displayPolicy: policy } : {});
    const listed = await instance.configuration!.listConfiguration() as unknown as Catalog;
    const { session } = await openTestSession(instance, directory);
    if (session.configuration.kind !== 'selectable') return assert.fail('the session configuration is selectable');
    const port = session.configuration;
    const applied: unknown[] = [];
    const live = await port.listConfiguration() as unknown as Catalog;
    for (const field of live.fields) {
      for (const option of field.options) {
        const current = await port.listConfiguration() as unknown as Catalog;
        const revision = current.fields.find((entry) => entry.key === field.key)!.revision;
        const result = await port.applyConfigurationSelection({ selection: { key: field.key, expectedCatalogRevision: current.revision, expectedFieldRevision: revision,
          value: { fieldKind: 'single_select', optionId: option.optionId } } } as never) as { status?: string };
        applied.push(`${field.key}=${option.optionId}:${result.status}`);
      }
    }
    await session.close({ reason: 'shutdown' });
    const ids = (shown: Catalog) => shown.fields.map((field) => `${field.key}:${field.options.map((option) => option.optionId).join(',')}`);
    return { ids: [...ids(listed), ...ids(live)], labels: listed.fields.flatMap((field) => field.options.map((option) => option.label)), applied,
      controls: JSON.stringify(sdk.received.controls) };
  };
  const plain = await catalog();
  assert.ok(plain.ids.length > 0 && plain.applied.filter((entry) => String(entry).endsWith(':completed')).length >= 3, plain.applied.join());
  for (const policy of Object.values(POLICIES)) {
    const shown = await catalog(policy as () => undefined);
    assert.deepEqual(shown.ids, plain.ids, 'every option is listed with Claude Code\'s own id');
    assert.deepEqual(shown.applied, plain.applied, 'every option is selectable as without a policy');
    assert.equal(shown.controls, plain.controls, 'Claude Code receives the same native values');
    assert.ok(shown.labels.every((label) => ['Claude Code default', 'Claude model', 'Effort level', 'Permission mode'].includes(label)), shown.labels.join());
  }
});
