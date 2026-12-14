// ------------------------------------------------------------------------------------------------
//                credentialDiscovery.test.ts - Attribute credential discovery to driver lifecycle phases
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions } from '../src/node/index.js';
import { discoveryPort, marker, observeDiscovery, plantDiscoveryStores, rotated, stores, type Access, type Store } from './support/credentialDiscovery.js';
import { offlineNetworkAttempts } from './support/fixtureNetwork.mjs';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';

const cases = {
  empty: { settingSources: [] },
  defaults: {},
  project: { settingSources: ['project'] },
  all: { settingSources: ['all'] },
  denied: { settingSources: [] },
} as const satisfies Record<string, Pick<CursorProviderOptions, 'settingSources'>>;
const policies = {
  omitted: {},
  ambient: { credentialDiscovery: 'ambient' },
  'declared-only': { credentialDiscovery: 'declared-only' },
} as const satisfies Record<string, CursorProviderOptions>;

async function probe(name: keyof typeof cases, policy: keyof typeof policies) {
  const fixture = await plantDiscoveryStores();
  const denied = name === 'denied' ? 'sibling' : undefined;
  const ambient = policy !== 'declared-only';
  return observeDiscovery(fixture, denied, async (take) => {
    // Exercise direct reads through both spellings before measuring the driver.
    fs.readFileSync(fixture.files.inline);
    await fs.promises.readFile(fixture.target);
    assert.deepEqual(take().filter(({ kind }) => kind === 'read').map(({ source }) => source), ['inline', 'inline']);
    // A later failed read of an already observed file must not count as a fresh success.
    const closed = await fs.promises.open(fixture.files.inline, 'r');
    await closed.close();
    await assert.rejects(closed.readFile(), { code: 'EBADF' });
    assert.deepEqual(take().filter(({ source }) => source === 'inline').map(({ kind }) => kind), ['open', 'attempt']);

    const { collect, definition, events, open, sessionInput, turn } = await import('./support.js');
    const { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentSessionId, parseAgentTurnId } = await import('@agen-ai/agent-protocol');
    const { payload } = await import('./support/mcpFixtures.js');
    const globalSettings: Store[] = name === 'defaults' || name === 'all' ? ['user', 'plugin'] : [];
    const project: Store[] = name === 'empty' || name === 'denied' ? [] : ['project'];
    const oauth: Store[] = ['current', 'sibling', 'inline'];
    const initial = [...oauth, ...globalSettings];
    const probes: Store[] = [...initial, 'sdk'];
    const active = [...probes, ...project];
    const results = [...oauth, ...globalSettings.filter((store) => store === 'plugin')];
    const phases: Record<string, Access[]> = {};
    const inline = 'declared-inline-value-8319';
    const mcpServers = { 'file-server': { url: 'https://example.invalid', headers: { 'X-Api-Key': inline } } };
    const decision = { kind: 'rejected', reason: 'Offline fixture.' } as const;
    const diagnostics: string[] = [];
    const options: CursorProviderOptions = {
      ...cases[name], ...policies[policy], credentials: 'harness-login', mcpServers,
      async onMcpAuthRequest() { return decision; },
      onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); },
    };
    const values = [...stores.map(marker), rotated.current, rotated.plugin, inline];
    const { port, calls, streaming } = await discoveryPort(fixture, values, (phase) => { phases[phase] = take(); });
    assert.deepEqual(take(), [], 'importing the driver and constructing the scripted SDK');
    const missing = await open({ ...options, async sdk() { throw new Error('Offline missing SDK'); } });
    try {
      phases.missing = take();
      assert.equal((await missing.registry.checkReadiness(definition.instanceId)).status, 'missing_executable');
      phases.missingReadiness = take();
    } finally {
      await missing.registry.dispose();
      phases.missingDispose = take();
    }
    // Split materialization and both types of run at native entry.
    const { registry, instance } = await open({ ...options, sdk: async () => {
      phases.initial = take();
      return port;
    } });
    try {
      phases.loaded = take();
      const ready = await registry.checkReadiness(definition.instanceId);
      assert.equal(ready.status, 'ready');
      const data = ready.diagnostics?.data as Record<string, unknown>;
      assert.equal(data.maskingMode, ambient ? undefined : 'declared-only');
      phases.readiness = take();
      assert.equal((await instance.authenticationState!.read()).status, 'authenticated');
      phases.account = take();
      assert((await instance.configuration!.listConfiguration()).fields.length);
      phases.catalog = take();
      const input = { ...sessionInput, workingDirectory: fixture.workspace };
      const session = await instance.adapter.createSession(input);
      phases.create = take();
      assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'ready');
      phases.active = take();
      assert(session.configuration.kind === 'selectable');
      assert((await session.configuration.listConfiguration()).fields.length);
      phases.sessionCatalog = take();
      const output = events(await collect(session.startTurn(turn).outputs));
      phases.postSend = take();
      assert.equal(calls.send.length, 1);
      assert.equal(output.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
      const masked = new Set([inline]);
      if (ambient) {
        for (const store of active) if (store !== denied) masked.add(marker(store));
        masked.add(rotated.current);
        if (active.includes('plugin')) masked.add(rotated.plugin);
      }
      const text = output.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
      assert.equal(text, payload(values.map((value) => masked.has(value) ? '[REDACTED]' : value).join(' | ')));
      const warningCodes = (rows: typeof output) => rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []);
      const timeout = 'cursor_credential_discovery_timeout';
      const warnings = ambient && denied ? [timeout] : [];
      assert.deepEqual(warningCodes(output), warnings);
      assert(session.operations.kind === 'supported');
      const manual: AgentProviderOutput[] = [];
      for (const operation of ['reload-settings', 'summarize']) {
        assert.equal((await session.operations.invokeOperation({
          invocation: { invocationId: parseAgentOperationInvocationId(operation), operationId: parseAgentOperationId('cursor-' + operation),
            expectedRevision: 1, values: [] },
          observationTurnId: parseAgentTurnId('turn:' + operation), onOutput(row) { manual.push(row); },
        })).status, 'completed');
        phases[operation] = take();
      }
      const summary = events(manual);
      assert.deepEqual(warningCodes(summary), warnings);
      assert(output.some((row) => row.type === 'item.completed' && row.payload.itemKind === 'mcp_tool_call'));
      assert(summary.some((row) => row.type === 'item.completed' && row.payload.itemKind === 'context_compaction'));
      const visible = JSON.stringify([output, summary]);
      for (const value of masked) assert(!visible.includes(value), value);
      assert.equal((await session.configuration.applyConfigurationSelection({ selection: {
        key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'enabled' },
      } })).status, 'completed');
      phases.reconfigure = take();
      await session.close({ reason: 'other' });
      assert.equal(calls.close.length, 2);
      phases.close = take();
      assert(instance.adapter.resumption.kind === 'supported');
      const resumed = await instance.adapter.resumption.resumeSession({ ...input, binding: session.binding,
        sessionId: parseAgentSessionId('session:resumed') });
      assert.equal(calls.create.length, 1);
      assert.equal(calls.resume.length, 2);
      assert.equal(calls.resume[0]?.options?.local?.autoReview, true);
      for (const native of [...calls.create, ...calls.resume.map(({ options }) => options)]) {
        assert.equal(native?.local?.cwd, fixture.workspace);
        assert.deepEqual(native?.local?.settingSources,
          name === 'defaults' ? ['project', 'user', 'team', 'mdm', 'plugins'] : cases[name].settingSources);
        assert.deepEqual(native?.mcpServers, mcpServers);
        assert.equal(typeof native?.local?.onConnectionStateChange, 'function');
        assert.deepEqual(await native?.local?.onMcpAuthRequest?.({ serverName: 'file-server', toolCallId: 'probe' }), decision);
      }
      phases.resume = take();
      const interrupted = collect(resumed.startTurn(turn).outputs);
      await streaming;
      phases.resumedPreflight = take();
      assert.equal(diagnostics.includes(timeout), ambient && !!denied);
      assert(resumed.interruption.kind === 'supported');
      assert.equal((await resumed.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' })).status, 'canceled');
      const canceledRows = events(await interrupted);
      assert.equal(canceledRows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'canceled');
      assert.deepEqual(warningCodes(canceledRows), ambient ? [timeout] : []);
      assert.deepEqual(calls.effects, ['reload', 'summarize', 'cancel']);
      phases.interrupt = take();
    } finally {
      await registry.dispose();
      phases.dispose = take();
    }
    assert.equal(calls.close.length, 3);
    assert.deepEqual(offlineNetworkAttempts(), []);
    assert.equal(diagnostics.includes('cursor_credential_discovery_timeout'), ambient);
    assert(phases.loaded.some(({ source, kind }) => source === 'sdk' && kind === 'metadata'));
    const expected: Record<string, Store[]> = {
      missing: initial, missingReadiness: probes, missingDispose: [],
      initial, loaded: [], readiness: probes, account: probes, catalog: probes, create: active, active, sessionCatalog: active,
      preflight: active, postSend: results, 'reload-settings': active, summaryPreflight: active, summarize: results,
      reconfigure: active, close: [], resume: active, resumedPreflight: active, interrupt: [], dispose: [],
    };
    assert.deepEqual(Object.keys(phases), Object.keys(expected));
    for (const [phase, sources] of Object.entries(expected)) {
      if (!ambient) {
        assert.deepEqual(phases[phase]!.filter(({ kind }) => kind !== 'metadata'), [], phase);
        continue;
      }
      const seen = (type: Access['kind']) => new Set(phases[phase]!.filter(({ kind }) => kind === type).map(({ source }) => source));
      assert.deepEqual(seen('attempt'), new Set(sources), phase + ' attempts');
      assert.deepEqual(seen('read'), new Set(sources.filter((store) => store !== denied)), phase + ' content');
      assert.deepEqual(seen('denied'), new Set(sources.filter((store) => store === denied)), phase + ' denial');
      assert.deepEqual(seen('git'), new Set(sources.filter((store) => store === 'project')), phase + ' git');
      assert.deepEqual(seen('directory'), new Set([
        ...(sources.includes('current') ? ['projects'] : []), ...(sources.includes('plugin') ? ['plugins'] : []),
      ]), phase + ' directories');
      for (const source of seen('open')) {
        // Cursor also looks for the absent inline companion in the unrelated project.
        assert(source === 'projects' ? sources.includes('current') : sources.some((store) => store === source), phase + ' open ' + source);
      }
    }
    const bySource: Record<string, Record<string, number>> = {};
    const byPhase = Object.fromEntries(Object.entries(phases).map(([phase, accesses]) => {
      const counts: Record<string, number> = {};
      for (const { source, kind } of accesses) {
        const total = bySource[source] ??= {};
        total[kind] = (total[kind] ?? 0) + 1;
        counts[kind] = (counts[kind] ?? 0) + 1;
      }
      return [phase, counts];
    }));
    return { byPhase, bySource };
  });
}

const child = '--cursor-discovery-probe';
if (process.argv[2] === child) {
  process.stdout.write(JSON.stringify(await probe(process.argv[3] as keyof typeof cases, process.argv[4] as keyof typeof policies)));
} else for (const name of Object.keys(cases)) for (const policy of Object.keys(policies)) {
  test(policy + ' credential discovery and masking with ' + (name === 'denied' ? 'a denied sibling read' : 'settingSources ' + name), (t) => {
    const home = fs.mkdtempSync(join(tmpdir(), 'cursor-discovery-home-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const result = execFileSync(process.execPath, ['--import', './tests/support/isolatedHome.mjs', '--import', 'tsx',
      fileURLToPath(import.meta.url), child, name, policy], {
      cwd: new URL('../', import.meta.url), env: childFixtureEnvironment({}, home), encoding: 'utf8', timeout: 30_000,
    });
    assert(Object.hasOwn(JSON.parse(result).byPhase, 'dispose'), 'the child completed the lifecycle');
    t.diagnostic(result);
  });
}
