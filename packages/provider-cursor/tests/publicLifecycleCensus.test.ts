import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { installedCursorRelease } from './support/releaseRecords.js';
import { publicLifecycleCensus } from './support/publicLifecycleCensus.js';

type Census = ReturnType<typeof publicLifecycleCensus>;
const policy: {
  methods: [string, boolean | 'sdk-send'][];
  ownedAwaits: [string, string, string][];
  callerWaits: [string, string][];
} = JSON.parse(readFileSync(new URL('./support/publicLifecyclePolicy.json', import.meta.url), 'utf8'));
// Only the scripted SDK handles expose the installed peer's SendOptions directly.
const sendSignal = compareHarnessVersions(installedCursorRelease(), '1.7.0') !== -1;
const expectedMethods = policy.methods.map(([path, signal]) =>
  [path, signal === 'sdk-send' ? sendSignal : signal] as const);
const ordered = <T>(rows: T[]) => rows.sort((a, b) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left === right ? 0 : 1;
});

function requireCoverage(census: Census) {
  const methods = census.methods.map(({ path, hasSignal }) => [path, hasSignal]);
  const owed = census.waits.filter(wait => !wait.callerWait).map(({ owner, expression }) => [owner, expression]);
  for (const [owner, expression] of owed) {
    assert(policy.ownedAwaits.some(([site, awaitable, cleanup]) => owner === site && expression === awaitable && cleanup),
      `Unclassified await: ${owner}: ${expression}`);
  }
  for (const { guarded, owner, expression } of census.callbacks) {
    assert(guarded, `Direct application callback: ${owner}: ${expression}`);
  }
  for (const [path, signal] of methods) {
    assert(expectedMethods.some(([method, hasSignal]) => method === path && hasSignal === signal), `Uncovered public method: ${path}`);
  }
  assert.deepEqual(census.unreached, [], 'The declaration graph must account for each source await.');
  assert.deepEqual(ordered(methods), ordered([...expectedMethods]));
  assert.deepEqual(ordered(owed), ordered(policy.ownedAwaits.map(([site, expression]) => [site, expression])));
  assert.deepEqual(ordered(census.waits.filter(wait => wait.callerWait).map(({ owner, kind }) => [owner, kind])),
    ordered([...policy.callerWaits]));
}

test('public Cursor declarations lead to a classified await and callback census', t => {
  const census = publicLifecycleCensus();
  requireCoverage(census);
  const awaits = census.waits.filter(({ kind }) => kind === 'await').length;
  assert.equal(census.callbacks.length, 11);
  t.diagnostic(`${census.methods.length} method paths, ${awaits} awaits, ${census.waits.length - awaits} caller-wait calls, ${census.callbacks.length} callbacks`);
});

function replace(filename: string, ...edits: readonly [string, string][]) {
  let source = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
  for (const [anchor, replacement] of edits) {
    assert.equal(source.split(anchor).length, 2, `${filename}: ${anchor}`);
    source = source.replace(anchor, replacement);
  }
  return new Map([[filename, source]]);
}

test('the census fails on a bypassed wait, a direct callback and an uncovered new method', t => {
  const bypasses = [
    { label: 'raw output wait', patch: replace('src/node/turn.ts',
      ['await (signal ? awaitSignal({ operation: pending, signal }) : pending)', 'await pending']),
    failure: /Unclassified await: .*\bnext\.output: pending/u },
    { label: 'direct start observer', patch: replace('src/node/session.ts',
      ["native.acknowledge('onProviderExecutionStarted', () => turn.onProviderExecutionStarted?.());", 'turn.onProviderExecutionStarted?.();']),
    failure: /Direct application callback: .*turn\.onProviderExecutionStarted/u },
    { label: 'tool approval outside the callback guard', patch: replace('src/node/controlRequests.ts',
      ['awaitCursorApplication(() => onToolApproval?.(request, scope), () => {})', 'onToolApproval?.(request, scope)']),
    failure: /Direct application callback: .*onToolApproval/u },
    { label: 'private request without cancellation', patch: replace('src/node/controlRequests.ts',
      ['await Promise.race([ask(request, context), canceled.promise])', 'await ask(request, context)']),
    failure: /Unclassified await: .*decide\.result: ask/u },
    { label: 'new returned method', patch: replace('src/node/driver.ts',
      ['export interface CursorProviderDriver extends AgentProviderDriver {',
        'export interface CursorProviderDriver extends AgentProviderDriver {\n  readonly extraRead: () => Promise<void>;'],
      ['return Object.freeze({\n    ...driver,', 'return Object.freeze({\n    ...driver,\n    extraRead() { return Promise.resolve(); },']),
    failure: /Uncovered public method: .*\.extraRead/u },
  ];
  for (const { label, patch, failure } of bypasses) {
    assert.throws(() => requireCoverage(publicLifecycleCensus(patch)), failure, label);
    t.diagnostic(`${label} failed with ${failure.source}`);
  }
});

test('the census requires the calling operation\'s own signal at each wait', t => {
  const receipt = 'const receipt = write.wait(settlement, { signal, onDeparture:';
  const substitutions = [
    { label: 'session lifetime at the management receipt', patch: replace('src/node/session.ts',
      [receipt, 'const receipt = write.wait(settlement, { signal: lifetime.signal, onDeparture:']), failure: /settleOperation\.(receipt|result)/u },
    { label: 'unrelated controller at the management receipt', patch: replace('src/node/session.ts',
      [receipt, 'const receipt = write.wait(settlement, { signal: new AbortController().signal, onDeparture:']), failure: /settleOperation\.(receipt|result)/u },
    { label: 'instance lifetime at the opening receipt', patch: replace('src/node/driver.ts',
      ['return write.observe(operation, signal, () => {', 'return write.observe(operation, lifetime.signal, () => {']), failure: /createInstance\.open/u },
    { label: 'undefined at the joined cancel receipt', patch: replace('src/node/authentication.ts',
      ['current.write.wait(current.cancelSettled, { signal, consume: false })', 'current.write.wait(current.cancelSettled, { signal: undefined, consume: false })']),
    failure: /cancel\.receipt/u },
    { label: 'undefined for the operation caller at its helper', patch: replace('src/node/session.ts',
      ['invokeOperation: (operation) => withSession(operation.signal, async (signal) => {', 'invokeOperation: (operation) => withSession(undefined, async (signal) => {']),
    failure: /invokeOperation\.receipt|settleOperation\.(receipt|result)/u },
    { label: 'helper scope replaced by the session lifetime', patch: replace('src/node/session.ts',
      ['try { return await run(scope.signal); }', 'try { return await run(lifetime.signal); }']), failure: /session\.ts|loadModels/u },
  ];
  for (const { label, patch, failure } of substitutions) {
    assert.throws(() => requireCoverage(publicLifecycleCensus(patch)), (error: Error) =>
      /Unclassified await/u.test(error.message) && failure.test(error.message), label);
    t.diagnostic(`${label} failed the census`);
  }
});

test('the census rejects a removed signal and indirect application callbacks', () => {
  assert.throws(() => requireCoverage(publicLifecycleCensus(replace('src/node/session.ts',
    ['const receipt = write.wait(settlement, { signal, onDeparture:',
      'const receipt = write.wait(settlement, { signal: undefined, onDeparture:']))),
  /Unclassified await: .*settleOperation\.receipt/u);
  const notify = "native.acknowledge('onProviderExecutionStarted', () => turn.onProviderExecutionStarted?.());";
  for (const callback of [
    'turn.onProviderExecutionStarted?.call(undefined);',
    'turn.onProviderExecutionStarted?.apply(undefined, []);',
    'if (turn.onProviderExecutionStarted) Reflect.apply(turn.onProviderExecutionStarted, undefined, []);',
    'const notify: (() => void) | undefined = turn.onProviderExecutionStarted; notify?.();',
  ]) {
    assert.throws(() => requireCoverage(publicLifecycleCensus(replace('src/node/session.ts', [notify, callback]))),
      /Direct application callback/u, callback);
  }
});
