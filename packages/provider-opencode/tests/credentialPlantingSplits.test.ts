// ------------------------------------------------------------------------------------------------
//                credentialPlantingSplits.test.ts - The credential differential across the native values of one public stream (D32, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import test from 'node:test';

import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { publicTexts, readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { answerRequest } from './support/drives.js';
import { openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { fieldRecordingPolicy } from './support/planting.js';
import { captured, comparePlanted, PLANTING_SILENCE_MS, plantingRuns, replayRoutes, writesOf, type PlantingRun } from './support/plantingReplay.js';
import { openRoute, ROUTES, type PlantingRoute } from './support/plantingRoutes.js';
import { assertSplits, BORDERED, LONG, LONG_SPLITS, PEM, PEM_SPLITS, SHAPES, siteMirror, siteNatives, siteStream, siteTexts, splitEvents,
  splitSites, SPLITS, type SplitShape, type SplitSite } from './support/plantingSplits.js';

/**
 * Every split point on a credential of a key's length, the long credential's and a key file's, each at one call per
 * point. `providerEnv` and a server password refuse a line break, so a PEM key reaches OpenCode by the other routes,
 * and by a declared literal the provider cannot classify, which only the declaration's converted forms protect.
 */
const SETS = [
  { name: 'a key-length credential split between them inside its first characters, at its middle, near its end and where the released part '
    + 'ends in its first character', values: BORDERED, sites: (shape: SplitShape) => splitSites(shape, SPLITS), routes: ROUTES },
  { name: 'a 2,516-character credential split between them after 1,100 characters, at its middle and near its end', values: LONG,
    sites: (shape: SplitShape) => splitSites(shape, LONG_SPLITS, 'long_'), routes: ROUTES },
  { name: 'an EC key the route carries as SEC1, printed as PKCS#8 (`openssl pkey`), split between them inside its first characters, at its '
    + 'middle and near its end', values: PEM, sites: (shape: SplitShape) => splitSites(shape, PEM_SPLITS, 'pem_'),
  routes: [...ROUTES.filter((route) => route !== 'provider_env' && route !== 'attach'), 'declared_literal'] as readonly PlantingRoute[] },
] as const;

type SplitReplay = ReplayRecord & { sites: readonly string[]; ends: readonly string[] };

/** One turn, each approval answered `once`: what each answer returned. */
async function drive(session: AgentProviderSession, outputs: AgentProviderOutput[], results: string[]): Promise<void> {
  const execution = session.startTurn(openCodeTurn('Work'));
  for await (const output of execution.outputs) {
    outputs.push(output);
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    results.push(`answer ${(await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) })).status}`);
  }
}

async function replay(sites: readonly SplitSite[], shape: SplitShape, policy: boolean, route: PlantingRoute, run: PlantingRun): Promise<SplitReplay> {
  const recording = fieldRecordingPolicy();
  const diagnostics: ProviderDiagnostic[] = [];
  const errors: unknown[] = [];
  const harness = await openRoute(route, run.key, { events: [openCodeSyntheticTurn(splitEvents(sites, run.planted))] },
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...(policy ? { displayPolicy: recording.policy } : {}),
      limits: { eventSilenceMs: PLANTING_SILENCE_MS, serverStartTimeoutMs: 10_000 } });
  try {
    const outputs: AgentProviderOutput[] = [];
    const results: string[] = [];
    const session = await captured(errors, () => harness.createSession());
    if (session) await captured(errors, () => drive(session, outputs, results));
    const ends = [...outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed' ? [`turn ${output.event.payload.outcome}`] : []),
      ...results, ...errors.map((error) => (error instanceof Error ? error.name : String(error)))];
    return { public: { outputs: readOutputs(outputs), results, errors, inputs: recording.inputs(), diagnostics: new Unordered(diagnostics) },
      writes: writesOf(harness), roots: harness.roots, sites: siteTexts(outputs, shape.stream), ends };
  } finally {
    await harness.dispose();
  }
}

test('the long credential is longer than 2,048 characters, and its first split releases more than 1,024 of them, under half', () => {
  const { length } = LONG.credential;
  const released = LONG_SPLITS[0]!.end(length);
  assert.deepEqual([LONG.ordinary.length, LONG.unechoed.length], [length, length]);
  assert.ok(length > 2_048 && released > 1_024 && released * 2 < length, `${length} characters, ${released} released`);
});

test('the planted key is the route\'s key converted, and the ordinary value has its length and lines but begins no key', () => {
  assert.equal(String(createPrivateKey(PEM.key!).export({ type: 'pkcs8', format: 'pem' })).trim(), PEM.credential);
  assert.notEqual(PEM.key, PEM.credential);
  assert.deepEqual(PEM.ordinary.split('\n').map((line) => line.length), PEM.credential.split('\n').map((line) => line.length));
  assert.ok(!PEM.ordinary.startsWith('-'));
});

test('the differential reads every public text: each string and key, evidence included, and a list\'s parts joined in order', () => {
  const texts = publicTexts({ outputs: new Unordered([{ event: { payload: { parts: ['sk_te', 'st_rest'] } }, evidence: { data: { field: 'deep' } } }]) });
  for (const text of ['sk_test_rest', 'deep', 'field', 'evidence']) assert.ok(texts.includes(text), `${text} was not read`);
});

test('the differential refuses half the credential published from any of its characters, not only from its first', () => {
  const middle = BORDERED.credential.slice(10, 10 + Math.ceil(BORDERED.credential.length / 2));
  const record = (text: string): ReplayRecord => ({ public: { outputs: [text] }, writes: [], roots: [] });
  assert.throws(() => comparePlanted('a middle stretch', { credential: record(`rest ${middle} [REDACTED]`), ordinary: record('rest'), baseline: record('rest') },
    { values: BORDERED }), /characters of the credential from its character 10 were published/u);
});

for (const shape of SHAPES) {
  for (const set of SETS.filter(({ values }) => !shape.summarized || values === BORDERED)) {
    test(`${shape.name}: ${set.name}, publish the credential as D56's views replace it and otherwise what an ordinary value and no `
      + 'credential publish, on every route that carries it, with and without a display policy', { timeout: 300_000 }, async () => {
      const { values, routes } = set;
      const sites = set.sites(shape);
      assertSplits(sites, values.credential);
      assertSplits(sites, values.ordinary);
      const asked = splitEvents(sites, values.ordinary).filter((entry) => entry.event.type === 'permission.asked').length;
      const ends = ['turn completed', ...Array.from({ length: asked }, () => 'answer delivered')];
      const expected = { credential: sites.map((site) => siteStream(site, values.credential, values.lineEnded)),
        ordinary: sites.map((site) => siteNatives(site, values.ordinary).join('')), ends: [ends, ends] };
      // A summary mirroring the next value alone shows what the stream showed for it.
      const splits = shape.summarized ? sites.map((site) => [siteNatives(site, values.ordinary)[1], siteMirror(site)] as const) : [];
      let cases = 0;
      for (const policy of [true, false]) {
        const replays = await replayRoutes((route, run) => replay(sites, shape, policy, route, run), routes, undefined, plantingRuns(values));
        for (const [route, planted] of replays) {
          const label = `${shape.name}, ${policy ? 'with' : 'without'} a display policy, ${route}`;
          // The ordinary replay publishing each site's native values joined is the split reaching one public stream.
          assert.deepEqual({ credential: planted.credential.sites, ordinary: planted.ordinary.sites, ends: [planted.credential.ends, planted.ordinary.ends] },
            expected, label);
          comparePlanted(label, planted, { values, splits });
          cases += 1;
        }
      }
      assert.equal(cases, 2 * routes.length, `${shape.name}: both display settings crossed with each route (${routes.join(', ')})`);    });
  }
}
