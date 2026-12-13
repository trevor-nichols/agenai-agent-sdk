// ------------------------------------------------------------------------------------------------
//                credentialPlantingAnswers.test.ts - The credential differential over every HTTP answer, one route per run (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { OPENCODE_CREDENTIAL_PLACEHOLDER } from '../src/node/credentials.js';
import { readOutputs, Unordered, type ReplayRecord } from './support/differential.js';
import { DRIVES, type DriveRecord } from './support/drives.js';
import { openCodeSelectedConfiguration } from './support/harness.js';
import { fieldRecordingPolicy } from './support/planting.js';
import type { LocationTurn, PlantedPositions } from './support/plantingRecording.js';
import { captured, comparePlanted, KEPT, PASSES, PLANTING_SILENCE_MS, replayRoutes, withoutEvents, type PlantingPass,
  type PlantingRun } from './support/plantingReplay.js';
import { baselineOf, openRoute, ROUTES, type PlantingRoute } from './support/plantingRoutes.js';
import { plantingTransport } from './support/plantingTransport.js';
import { publishedView } from './support/publishedView.js';

const RESETS = Date.parse('2026-11-20T00:00:00.000Z');
const meter = (percent: number) => ({ percent, limited: false, resetsAt: RESETS });
/** OpenCode's Console usage limits, a budget's model ids holding the value at their end and start. */
const usageLimits = (planted: string) => ({
  workspace: { id: 'wrk_planted', name: 'Planted workspace' }, go: { rolling: meter(24), weekly: meter(61), monthly: meter(12) },
  budgets: [{ id: 'bud_planted', limit: 50, spent: 12.5, coverage: 'models', resetsAt: RESETS,
    models: [{ providerID: 'anthropic', modelID: `claude-${planted}`, name: 'Claude' }, { providerID: `${planted}-gateway`, modelID: 'opus' }] }],
});

/**
 * Routes whose variable an integration catalog designates: a planted variable name or method type (`env`) there
 * designates nothing, so those stay OpenCode's; the other routes plant them.
 */
const DESIGNATED: ReadonlySet<PlantingRoute> = new Set(['inherited', 'late_catalog']);

/**
 * Readiness, the authentication state, the catalog, OpenCode's logins (listed, started by the published method id,
 * cancelled), a turn, the environment, the account quota and sign-out, with the value planted in every string of every
 * HTTP answer and event. The credential reaches OpenCode by `route` alone; with no credential, by none.
 */
async function replayAnswers(pass: PlantingPass, turn: LocationTurn, route: PlantingRoute, run: PlantingRun):
  Promise<ReplayRecord & { positions: PlantedPositions; signOutHeld: boolean }> {
  const recording = fieldRecordingPolicy();
  const diagnostics: ProviderDiagnostic[] = [];
  const errors: unknown[] = [];
  const values: Record<string, unknown> = {};
  const skip = DESIGNATED.has(route) ? new Set([...pass.skip, 'names', 'type']) : pass.skip;
  const transport = plantingTransport({ planted: run.planted, kept: KEPT, plantable: (key) => !skip.has(key), turn });
  // The installed version OpenCode prints, which readiness and its advisory carry, holds the value too.
  const harness = await openRoute(route, run.key, { events: ['native-turn'], version: `2.2.5-${run.planted}`, usageLimits: usageLimits(run.planted) },
    { fetch: transport.fetch, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...(pass.policy ? { displayPolicy: recording.policy } : {}),
      limits: { loginPollIntervalMs: 20, eventSilenceMs: PLANTING_SILENCE_MS } });
  // A published id with the value, or the placeholder for it, wherever it was planted.
  const names = (published: string, native: string) =>
    published.replaceAll(OPENCODE_CREDENTIAL_PLACEHOLDER, '').replaceAll(run.planted, '').includes(native);
  try {
    const { instance } = harness;
    values.catalog = await captured(errors, () => instance.configuration!.listConfiguration());
    values.readiness = await captured(errors, () => harness.checkReadiness());
    values.state = await captured(errors, () => instance.authenticationState!.read());
    const port = instance.adapter.authentication;
    if (port.kind === 'supported') {
      const methods = await captured(errors, () => port.listMethods!()) ?? [];
      values.methods = methods;
      const method = methods.find((candidate) => candidate.flow === 'browser' && names(candidate.methodId, 'chatgpt-browser'));
      const progress: unknown[] = [];
      if (method) {
        await captured(errors, async () => {
          for await (const output of port.start({ attemptId: 'login:planted', flow: 'browser', methodId: method.methodId })) {
            if (output.kind !== 'authentication') continue;
            progress.push(output.progress);
            if (output.progress.status === 'awaiting_user') progress.push(await port.cancel({ attemptId: 'login:planted' }));
          }
        });
      }
      values.login = progress;
    }
    // The session chooses a model by the option id the catalog published, which the provider routes back to OpenCode's.
    const catalog = values.catalog as Awaited<ReturnType<NonNullable<typeof instance.configuration>['listConfiguration']>> | undefined;
    const field = catalog?.fields.find((candidate) => candidate.key === 'model');
    const model = field?.fieldKind === 'single_select' ? field.options.find((option) => names(option.optionId, 'gpt-6.1-terra')) : undefined;
    values.optionId = model?.optionId;
    const session = await captured(errors, () => harness.createSession(openCodeSelectedConfiguration(model ? [{ key: 'model', optionId: model.optionId }] : [])));
    const record: DriveRecord = { outputs: [], results: [] };
    if (session) {
      await captured(errors, () => DRIVES['native-turn'](async () => session, record));
      values.view = withoutEvents(await publishedView(session, record.outputs, { errors }));
    }
    const quota = instance.accountQuota;
    values.quota = await captured(errors, async () => quota.kind === 'query_and_observe' ? quota.query({ signal: AbortSignal.timeout(10_000) }) : null);
    let signOutHeld = false;
    if (port.kind === 'supported') {
      // The sign-out stops the server it starts as it ends, whether or not that server's first reads have finished, and
      // a read the stop cut short is reported late. Which comes first follows the machine's load, so OpenCode's answer to
      // that server's saved-accounts read waits for the sign-out to return: the stop comes first in every replay.
      const saved = transport.holdSavedAccounts();
      values.signOut = await captured(errors, async () => port.signOut?.() ?? null);
      signOutHeld = saved.release();
    }
    return { public: { ...values, outputs: readOutputs(record.outputs as AgentProviderOutput[]), results: new Unordered(record.results), errors,
      inputs: recording.inputs(), diagnostics: new Unordered(diagnostics) },
      writes: transport.writes, roots: harness.roots, positions: transport.positions(), signOutHeld };
  } finally {
    await harness.dispose();
  }
}

/**
 * What an API key itself decides, which OpenCode's own sign-in with no credential cannot share: readiness's status and
 * authentication route, the authentication state, sign-out (offered only on OpenCode's own sign-in) and the diagnostics of
 * the reads sign-out makes. Everything else, every text and identity included, is still compared.
 */
function apiKeyFacts(published: ReplayRecord['public']): ReplayRecord['public'] {
  const { state: _state, signOut: _signOut, diagnostics: _diagnostics, readiness, ...rest } = published;
  const { status: _status, reason: _reason, diagnostics, ...version } = (readiness ?? {}) as Record<string, unknown>;
  const { authentication: _authentication, ...data } = ((diagnostics as { data?: object } | undefined)?.data ?? {}) as Record<string, unknown>;
  return { ...rest, readiness: { ...version, data } };
}

/**
 * Whether the replay reached each port: errors, the login awaiting its user, the chosen model, the quota and its budget's
 * models, and the sign-out's server with its saved-accounts read held and the one late notice its stop published.
 */
function reached(replay: ReplayRecord & { signOutHeld: boolean }): unknown {
  const quota = replay.public.quota as AgentAccountQuotaSnapshot | undefined;
  const late = (replay.public.diagnostics as Unordered).entries
    .filter((diagnostic) => (diagnostic as ProviderDiagnostic).reasonCode === 'opencode_credential_read_late').length;
  return { errors: replay.public.errors, login: inspect(replay.public.login).includes('awaiting_user'), model: typeof replay.public.optionId,
    quota: quota?.state, budgetModels: quota?.state === 'available' ? quota.windows.flatMap((window) => window.applicability.kind === 'models'
      ? [window.applicability.modelIds.length] : []) : null, signOut: { held: replay.signOutHeld, late } };
}

for (const pass of PASSES) {
  for (const turn of [0, 1, 2] as const) {
    test(`a credential planted in ${pass.fields} of every HTTP answer and event, location turn ${turn}, the usage limits included, publishes `
      + 'and writes what an ordinary value does, and what no credential does, on every route', { timeout: 600_000 }, async () => {
      // A designated route plants fewer fields, so its baseline is planted alike and its own.
      const replays = await replayRoutes((route, run) => replayAnswers(pass, turn, route, run), ROUTES,
        (route) => `${baselineOf(route)}${DESIGNATED.has(route) ? ' designated' : ''}`);
      for (const [route, replay] of replays) {
        comparePlanted(`HTTP answers, ${pass.fields}, location turn ${turn}, ${route}`, replay, route === 'provider_env' ? { routeFacts: apiKeyFacts } : {});
        // Sign-out is offered only on OpenCode's own sign-in, never an API key's.
        const signOut = route === 'provider_env' ? { held: false, late: 0 } : { held: true, late: 1 };
        assert.deepEqual(reached(replay.credential), { errors: [], login: true, model: 'string', quota: 'available', budgetModels: [2], signOut },
          `${route}: ${inspect({ login: replay.credential.public.login, methods: replay.credential.public.methods }, { depth: 4, breakLength: Infinity })}`);
        assert.ok(replay.credential.positions.every((count) => count > 0), `${route}: every location is planted`);
      }
      assert.deepEqual([...replays.keys()], [...ROUTES], 'every route, one per run');
    });
  }
}
