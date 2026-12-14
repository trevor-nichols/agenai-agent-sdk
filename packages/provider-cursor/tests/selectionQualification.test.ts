// ------------------------------------------------------------------------------------------------
//                selectionQualification.test.ts - Offline controls for the attended qualification lifecycle
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CursorSdkModule } from '@agen-ai/provider-cursor/node';
import type { ModelSelection, SDKModel } from '@cursor/sdk';
import { selectionReceipt, selectionSettings, type SelectionSettings } from './support/selectionCases.js';
import { qualifySelection } from './support/selectionQualification.js';

const flags = {
  AGEN_AI_LIVE_SMOKE: '1', AGEN_AI_LIVE_SMOKE_PROVIDERS: 'cursor_sdk',
  AGEN_AI_LIVE_SMOKE_CREDENTIALS: 'harness-login', AGEN_AI_LIVE_SMOKE_LOGIN_FLOW: 'browser',
  AGEN_AI_CURSOR_SELECTION_PROOF: '1', AGEN_AI_CURSOR_OWNER_ATTENDING: '1',
};
const settings = { maximumSends: 1, mode: 'explicit', model: 'composer-2.5' } as const;
const fast = { id: 'fast', value: 'false' };
const fastOn = { id: 'fast', value: 'true' };
const composer: SDKModel = { id: settings.model, displayName: 'Composer',
  parameters: [{ id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true' }] }] };
const auto: SDKModel = { id: 'tern-router', displayName: 'Router', aliases: ['auto'] };
const repeated = { displayName: 'Same', params: [fast], isMaxMode: true };
const distinct = { displayName: 'Distinct', params: [fastOn], isMaxMode: true };
const maxModel = { ...composer, variants: [repeated, distinct] };
const conflictingFast = [
  { id: 'fast', displayName: 'Fast', values: [{ value: 'true' }] },
  { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }] },
];

test('only the dedicated attended browser flow admits a selection proof', () => {
  assert.deepEqual(selectionSettings(flags), settings);
  for (const name of Object.keys(flags)) {
    assert.equal(selectionSettings({ ...flags, [name]: undefined }), undefined);
    assert.equal(selectionSettings({ ...flags, [name]: 'other' }), undefined);
  }
  for (const overrides of [
    { AGEN_AI_CURSOR_SELECTION_MAX_SENDS: '0' }, { AGEN_AI_CURSOR_SELECTION_MAX_SENDS: '3' },
    { AGEN_AI_CURSOR_SELECTION_CASE: 'all' }, { AGEN_AI_LIVE_SMOKE_WORKSPACE: tmpdir() }, { AGEN_AI_LIVE_SMOKE_KEEP: '1' },
  ]) assert.throws(() => selectionSettings({ ...flags, ...overrides }));
  assert.deepEqual(selectionSettings({ ...flags, AGEN_AI_CURSOR_SELECTION_MAX_SENDS: '2', AGEN_AI_CURSOR_SELECTION_CASE: 'control' }),
    { ...settings, maximumSends: 2, mode: 'control' });
});

type Scenario = {
  mode?: SelectionSettings['mode'];
  maximumSends?: 1 | 2;
  rows?: SDKModel[];
  openingRows?: SDKModel[];
  controlRows?: SDKModel[];
  failRefresh?: boolean;
  mutateOnCreate?: (rows: SDKModel[]) => void;
  version?: string;
  priorLogin?: boolean;
  fail?: 'login' | 'wait' | 'mismatch' | 'logout';
  derived?: boolean;
  retryClose?: boolean;
  blockedClose?: boolean;
};

async function exercise(t: TestContext, scenario: Scenario = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'qualification-'));
  t.after(() => rm(scratch, { force: true, recursive: true }));
  const opened: ModelSelection[] = [];
  let login = scenario.priorLogin ?? false;
  let logouts = 0, shown = 0, keyReads = 0, closes = 0, retried = false;
  let catalogs = 0, blocked = scenario.blockedClose, closeAttempts = 0, sends = 0;
  const rows = structuredClone(scenario.rows ?? [composer, auto]);
  const sdk: CursorSdkModule = {
    version: scenario.version ?? '1.4.2',
    getDefaultSdkAuthPath: () => join(scratch, 'auth'),
    Cursor: {
      auth: {
        async status() { return login ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' }; },
        async login(options = {}) {
          options.onLoginUrl?.('https://cursor.com/login?challenge=synthetic-only');
          login = true;
          if (scenario.fail === 'login') throw new Error('private-login-failure');
          return { apiKeyExpiresAtMs: Date.now() + 60_000, get apiKey(): string { keyReads++; throw new Error('private-key'); } };
        },
        async logout() {
          logouts++;
          if (scenario.fail === 'logout') throw new Error('private-logout-failure');
          login = false;
        },
      },
      models: { async list() {
        catalogs++;
        if (opened.length && scenario.failRefresh) throw new Error('private-refresh-error');
        if (opened.length && scenario.controlRows) return scenario.controlRows;
        return catalogs > 2 && scenario.openingRows ? scenario.openingRows : rows;
      } },
    },
    Agent: { async create(options) {
      const requested = options.model;
      assert(requested);
      opened.push(requested);
      scenario.mutateOnCreate?.(rows);
      const model = requested.id === 'auto' ? { id: auto.id } : { ...requested, ...(scenario.derived ? { maxMode: true } : {}) };
      const agentId = `private-agent-${opened.length}`;
      return {
        agentId, model,
        async send() {
          sends++;
          const ids = { id: `private-run-${opened.length}`, requestId: `private-request-${opened.length}` };
          return { ...ids, agentId, model, async *stream() {}, async cancel() {},
            async wait() {
              if (scenario.fail === 'wait') throw new Error('private-wait-failure');
              return { ...ids, status: 'finished', model: scenario.fail === 'mismatch' ? { id: 'other' } : model };
            } };
        },
        close() { closes++; },
        async [Symbol.asyncDispose]() {
          closeAttempts++;
          if (blocked) throw new Error('private-ongoing');
          if (scenario.retryClose && !retried) { retried = true; throw new Error('private-retry'); }
          closes++;
        },
      };
    } },
  };
  let outcome = await qualifySelection(sdk, { ...settings, mode: scenario.mode ?? 'explicit',
    maximumSends: scenario.maximumSends ?? 1 }, scratch, async () => { shown++; });
  if (blocked) {
    const initial = selectionReceipt.parse(outcome.receipt);
    assert.equal(initial.stage, 'cleanup');
    assert.equal(initial.cleanupOwed, 'session');
    assert(!initial.disposed && !initial.signedOut && !initial.closed && !logouts);
    assert.doesNotMatch(JSON.stringify(initial), /private-|synthetic-only|cursor\.com|composer-2\.5|tern-router/u);
    assert(outcome.retryCleanup);
    assert.equal(closeAttempts, 2);
    const first = outcome.retryCleanup();
    assert.equal(outcome.retryCleanup(), first);
    outcome = await first;
    assert.deepEqual(outcome.receipt, initial);
    assert.equal(closeAttempts, 4);
    blocked = false;
    assert(outcome.retryCleanup);
    outcome = await outcome.retryCleanup();
    assert.equal(closeAttempts, 5);
    assert.equal(sends, 1);
    assert.equal(opened.length, 1);
    assert.equal(initial.closed, 0);
    assert.equal(outcome.receipt.stage, 'cleanup');
  }
  const result = outcome.receipt;
  assert.equal(result.counts.sends, sends);
  assert.equal(outcome.retryCleanup, undefined);
  assert.equal(result.cleanupOwed, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private-|synthetic-only|cursor\.com|composer-2\.5|tern-router/u);
  assert(selectionReceipt.safeParse(result).success);
  assert(!selectionReceipt.safeParse({ ...result, stage: 'private-details' }).success);
  assert(!selectionReceipt.safeParse({ ...result, counts: { ...result.counts, nativeId: 'private-id' } }).success);
  assert.equal(keyReads, 0);
  assert.equal(retried, Boolean(scenario.retryClose));
  assert.equal(closes, opened.length);
  assert.equal(result.closed, opened.length);
  assert.equal(logouts, Number(result.loginStarted));
  assert.equal(result.signedOut, result.loginStarted && scenario.fail !== 'logout');
  assert.equal(result.disposed, scenario.fail !== 'logout');
  assert.equal(shown, Number(result.loginStarted));
  assert.equal(login, Boolean(scenario.priorLogin || scenario.fail === 'logout'));
  return { result, opened };
}

for (const [label, scenario, resolution, models] of [
  ['one send', {}, 'outside_budget', [settings.model]],
  ['failed close retried on the same owner', { retryClose: true }, 'outside_budget', [settings.model]],
  ['second send for alias', { maximumSends: 2 }, 'alias', [settings.model, 'auto']],
  ['only the alias', { mode: 'control' }, 'alias', ['auto']],
  ['combined max', { maximumSends: 2, derived: true }, 'max', [settings.model]],
  ['unavailable control', { rows: [composer] }, 'unavailable', [settings.model]],
  ['only the distinct max variant', { mode: 'control', derived: true, rows: [maxModel] }, 'max', [settings.model]],
  ['identical max control excluded', { maximumSends: 2, rows: [{ ...composer, variants: [repeated] }] },
    'unavailable', [settings.model]],
] satisfies [string, Scenario, string, string[]][]) {
  test(`attended flow with synthetic SDK: ${label}`, async t => {
    const { result, opened } = await exercise(t, scenario);
    assert.equal(result.stage, 'complete');
    assert(result.signedIn && result.rematerialized && result.discoveryOnly && result.advertised);
    assert.equal(result.resolution, resolution);
    assert.equal(result.explicit, scenario.mode !== 'control');
    assert.deepEqual(opened.map(choice => choice.id), models);
    if (models.includes(settings.model)) assert.deepEqual(opened[0]?.params, [scenario.mode === 'control' ? fastOn : fast]);
    for (const count of [...Object.values(result.counts), result.terminals, result.completed, result.settled, result.verified]) {
      assert.equal(count, models.length);
    }
  });
}

test('persistent disposal debt returns a bounded failure and retries only the original cleanup', { timeout: 8_000 }, async t => {
  const { result } = await exercise(t, { maximumSends: 2, blockedClose: true });
  assert.equal(result.verified, 1);
  assert(result.signedOut && result.disposed);
});

test('the second case cannot follow a changed alias after a verified explicit send', async t => {
  const { result } = await exercise(t, { maximumSends: 2, controlRows: [composer, { ...auto, id: 'other' }] });
  assert.equal(result.stage, 'opening');
  assert(!result.advertised && result.explicit && result.disposed);
  assert.equal(result.verified, 1);
  assert.equal(result.counts.sends, 1);
  assert.equal(result.counts.creates, 1);
});

test('a newly available alias does not replace the selected max variant', async t => {
  const { result, opened } = await exercise(t, {
    mode: 'control', rows: [maxModel], controlRows: [auto, maxModel], derived: true,
  });
  assert.equal(result.stage, 'complete');
  assert.equal(result.resolution, 'max');
  assert.deepEqual(opened, [{ id: settings.model, params: [fastOn] }]);
});

for (const [label, scenario] of [
  ['alias became literal Auto', { controlRows: [{ id: 'auto', displayName: 'Auto' }] }],
  ['alias moved to another target', { controlRows: [{ ...auto, id: 'other' }] }],
  ['max no longer required', { rows: [maxModel], controlRows: [{ ...composer,
    variants: [{ ...distinct, isMaxMode: false }] }] }],
  ['max variant removed', { rows: [maxModel], controlRows: [composer] }],
  ['explicit Fast unavailable', { mode: 'explicit', controlRows: [{ ...composer, parameters: [] }] }],
  ['conflicting Fast menus', { mode: 'explicit', controlRows: [{ ...composer, parameters: conflictingFast }] }],
  ['conflicting Fast menus on max', { rows: [maxModel], controlRows: [{ ...maxModel, parameters: conflictingFast }] }],
  ['explicit model became Auto', { mode: 'explicit', controlRows: [{ ...composer, aliases: ['auto'] }] }],
  ['selected max model became Auto', { rows: [maxModel], controlRows: [{ ...maxModel, aliases: ['auto'] }] }],
  ['Fast exists on a different model only', { mode: 'explicit',
    controlRows: [{ ...composer, parameters: [] }, { ...composer, id: 'another' }] }],
  ['dependent menu withheld despite a valid Fast entry', { mode: 'explicit',
    controlRows: [{ ...composer, parameters: [...composer.parameters!, { id: '', displayName: 'Blank', values: [] }] }] }],
  ['catalog read failed', { failRefresh: true }],
] satisfies [string, Scenario][]) {
  test(`fresh catalog after creation prevents a send: ${label}`, async t => {
    const { result } = await exercise(t, { mode: 'control', ...scenario });
    assert.equal(result.stage, 'opening');
    assert(!result.advertised && result.signedOut && result.disposed);
    assert.deepEqual(result.counts, { creates: 1, sends: 0, streams: 0, waits: 0 });
    assert.equal(result.closed, 1);
  });
}

for (const [label, scenario] of [
  ['alias became literal', { openingRows: [{ id: 'auto', displayName: 'Auto' }] }],
  ['alias changed target', { openingRows: [{ ...auto, id: 'other' }] }],
  ['max became optional', { rows: [maxModel], openingRows: [{ ...composer,
    variants: [distinct, { ...distinct, isMaxMode: false }] }] }],
  ['max variant disappeared', { rows: [maxModel], openingRows: [composer] }],
  ['alias changed after create', { mutateOnCreate: rows => { rows[1] = { ...auto, id: 'other' }; } }],
] satisfies [string, Scenario][]) {
  test(`catalog drift stops before dispatch: ${label}`, async t => {
    const { result } = await exercise(t, { ...scenario, mode: 'control' });
    assert(!result.advertised);
    assert.equal(result.counts.sends, 0);
    assert.equal(result.counts.creates, Number(Boolean(scenario.mutateOnCreate)));
  });
}

for (const [label, scenario, stage, sends] of [
  ['existing account', { priorLogin: true }, 'signed-out', 0],
  ['ambiguous route', { version: '1.6.0' }, 'signed-out', 0],
  ['partial enrollment', { fail: 'login' }, 'browser', 0],
  ['unavailable Fast', { rows: [auto] }, 'catalog', 0],
  ['ambiguous alias', { mode: 'control', rows: [composer, auto, { ...auto, id: 'other' }] }, 'catalog', 0],
  ['duplicate L1 in control-only mode', { mode: 'control', rows: [{ ...composer, variants: [repeated] }] }, 'catalog', 0],
  ['wait error', { fail: 'wait' }, 'comparison', 1],
  ['contradiction', { fail: 'mismatch' }, 'comparison', 1],
  ['logout failure', { fail: 'logout' }, 'cleanup', 1],
] satisfies [string, Scenario, string, number][]) {
  test(`qualification fails without replay: ${label}`, async t => {
    const { result } = await exercise(t, scenario);
    assert.equal(result.stage, stage);
    assert.equal(result.counts.sends, sends);
    assert.equal(result.verified, Number(scenario.fail === 'logout'));
  });
}
