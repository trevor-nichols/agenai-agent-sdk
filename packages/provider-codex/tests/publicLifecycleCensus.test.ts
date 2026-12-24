import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createCloseCallGraph, namePath } from './support/closeCallGraph.js';
import { inspectApplicationCallbacks, inspectLifecycleGraph, lifecycleLocation } from './support/publicLifecycleGraph.js';
import { publicLifecycleExceptions } from './support/publicAbortCases.js';
import { describeLifecycleMethod, discoverLifecycleSurface, lifecycleMethodKey } from './support/publicLifecycleSurface.js';

test('the compiler derives the Codex lifecycle surface, waits and callbacks from the package entrypoints', (t) => {
  const graph = createCloseCallGraph();
  const methods = discoverLifecycleSurface(graph);
  const walk = inspectLifecycleGraph(graph, methods);
  const callbacks = inspectApplicationCallbacks(graph, methods);
  assert.ok(methods.some(({ path }) => path.endsWith('.materialize().adapter.createSession')));
  assert.ok(walk.waits.size > 0);
  assert.ok(callbacks.size > 0);
  assert.deepEqual([...walk.missing].filter((path) => !publicLifecycleExceptions[lifecycleMethodKey(path)]), [],
    'every published method resolves to an implementation');
  assert.deepEqual([...walk.invalidCallerWaits].map(lifecycleLocation), [],
    'every caller-wait primitive receives an AbortSignal that can release its wait');
  // A guest owns its reservation through cancellation. Racing any of these joins against
  // the caller signal could release the account while the supervisor or a callback is live.
  const joins = [...walk.exposedWaits].map((site) => ({
    routes: [...walk.waits.get(site)!.routes],
    wait: site.getText(),
  }));
  assert.deepEqual(joins, [
    'await Promise.all([output, diagnostics])',
    'await Promise.race([leader, cleanupFailed.promise])',
    'await Promise.all([showing, admission])',
    'await stopping',
  ].map((wait) => ({ routes: ['./node:runCodexGuest'], wait })),
  'only the guest reservation joins may wait outside the caller-wait primitive');
  assert.deepEqual([...callbacks].flatMap(([site, { callback, guarded }]) => guarded ? [] : [`${callback} at ${lifecycleLocation(site)}`]), [],
    'every discovered application callback must use the callback invoker');
  if (process.env.AGENAI_LIFECYCLE_CENSUS_DETAIL === '1') {
    const methodIds = new Map(methods.map((method, index) => [method.path, index + 1]));
    for (const method of methods) t.diagnostic(`METHOD\t${methodIds.get(method.path)}\t${describeLifecycleMethod(method)}`);
    for (const path of walk.missing) t.diagnostic(`UNIMPLEMENTED	${path}`);
    for (const [site, info] of walk.waits) {
      t.diagnostic(`AWAIT	${lifecycleLocation(site)}	${namePath(site)}	${[...info.coverage].join(',')}	${site.expression?.getText().replace(/\s+/gu, ' ')}`);
    }
    for (const [site, info] of callbacks) t.diagnostic(`CALLBACK	${lifecycleLocation(site)}	${info.callback}	${info.guarded}`);
  }
  t.diagnostic(`${methods.length} public paths, ${walk.waits.size} wait sites, ${callbacks.size} callback sites`);
});

test('the census detects removed signals and indirect application callback calls', () => {
  const driver = readFileSync(new URL('../src/node/driver.ts', import.meta.url), 'utf8');
  const output = readFileSync(new URL('../src/node/instanceOutput.ts', import.meta.url), 'utf8');
  const configuration = 'waitForCodexCaller(settings.read(input.signal ?? new AbortController().signal), input.signal)';
  const authentication = 'waitForCodexCaller(homes.state(input.signal ?? new AbortController().signal), input.signal)';
  const diagnostic = "{ ...codexFailureWithoutExit('codex_application_callback_failed'), operation }";
  const observer = `notifyCodexObserver(() => options.onDiagnostic?.(${diagnostic}));`;
  assert.ok(driver.includes(configuration) && driver.includes(authentication) && output.includes(observer));

  const withoutSignals = [
    configuration.replace(', input.signal)', ', undefined)'),
    authentication.replace(', input.signal)', ')'),
  ] as const;
  const bypasses = [
    `options.onDiagnostic?.call(options, ${diagnostic})`,
    `options.onDiagnostic?.apply(options, [${diagnostic}])`,
    `Reflect.apply(options.onDiagnostic, options, [${diagnostic}])`,
    `report?.(${diagnostic})`,
    `stored.report?.(${diagnostic})`,
  ];
  const changedDriver = driver.replace(configuration, withoutSignals[0]).replace(authentication, withoutSignals[1]);
  const changedOutput = output.replace(observer, [
    `${bypasses[0]}; ${bypasses[1]}; if (options.onDiagnostic) ${bypasses[2]};`,
    `const report = options.onDiagnostic; ${bypasses[3]}; const stored = { report }; ${bypasses[4]};`,
  ].join('\n'));
  const graph = createCloseCallGraph(new Map([
    ['provider-codex/src/node/driver.ts', changedDriver],
    ['provider-codex/src/node/instanceOutput.ts', changedOutput],
  ]));
  const methods = discoverLifecycleSurface(graph);
  const { invalidCallerWaits } = inspectLifecycleGraph(graph, methods);
  assert.deepEqual([...invalidCallerWaits].map((site) => site.getText()).sort(), [...withoutSignals].sort());
  const unguarded = [...inspectApplicationCallbacks(graph, methods)]
    .filter(([, { guarded }]) => !guarded).map(([site]) => site.getText());
  assert.deepEqual(unguarded.sort(), bypasses.sort());
});
