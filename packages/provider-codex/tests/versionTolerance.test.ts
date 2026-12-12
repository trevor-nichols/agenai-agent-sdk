// ------------------------------------------------------------------------------------------------
//                versionTolerance.test.ts - Any reported Codex version runs; readiness only advises (D36, P3) - Dependencies: codexHarness, seamsInstance, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import {
  canonicalEvents,
  completeNativeTurn,
  createProtocolSessionProcess,
  protocolTurn,
  sentParams,
  startNativeTurn,
} from './support/protocolSession.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const NEWER_USER_AGENT = 'codex_cli_rs/0.999.0 (Ubuntu 24.4.0; x86_64) unknown';

/** What readiness says about the version: status, the version it reports, and the advisory code if any. */
function versionReport(readiness: AgentProviderReadiness) {
  const diagnostics = readiness.diagnostics.data as Record<string, unknown>;
  const advisory = diagnostics.compatibilityAdvisory as { readonly code: string } | undefined;
  return {
    status: readiness.status,
    version: readiness.version,
    reportedVersion: diagnostics.reportedVersion,
    advisory: advisory === undefined ? 'none' : advisory.code,
  };
}

// ------------------------------------------------------------------------------------------------
//                Tests
// ------------------------------------------------------------------------------------------------

test('a Codex newer than any recorded release is ready with an advisory, and its session runs a turn', async (t) => {
  const thread = 'thread-newer-codex';
  const codex = createProtocolSessionProcess({
    threadId: thread,
    userAgent: NEWER_USER_AGENT,
    onTurnStart(process, id, turn) {
      startNativeTurn(process, id, thread, `turn-${turn}`);
      completeNativeTurn(process, thread, `turn-${turn}`);
    },
  });
  const harness = await createCodexTestInstance({ processes: [codex], probe: { userAgent: NEWER_USER_AGENT } });
  t.after(() => harness.dispose());

  assert.deepEqual(versionReport(await harness.instance.checkReadiness()), {
    status: 'ready', version: '0.999.0', reportedVersion: '0.999.0', advisory: 'codex_version_newer_than_recorded',
  });
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const events = canonicalEvents(await Array.fromAsync(readProviderOutputs(
    session.startTurn(protocolTurn('codex-newer-version-turn')).outputs)));

  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed');
  assert.equal(terminal.payload.outcome, 'completed');
  assert.equal(sentParams(codex, 'turn/start').length, 1);
});

test('only the declared userAgent controls readiness, even when initialize adds version-like fields', async (t) => {
  const cases: readonly (readonly [CodexJsonValue, ReturnType<typeof versionReport>])[] = [
    [{ userAgent: 'codex_cli_rs (Ubuntu 24.4.0; x86_64) unknown' },
      { status: 'ready', version: undefined, reportedVersion: null, advisory: 'codex_version_unreported' }],
    [{ userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown', version: '7.6.5', codexVersion: '7.6.5',
      server: { version: '7.6.5', userAgent: 'codex_cli_rs/7.6.5' }, user_agent: 'codex_cli_rs/7.6.5' },
      { status: 'ready', version: '0.167.2', reportedVersion: '0.167.2', advisory: 'none' }],
    [{ userAgent: 'codex_cli_rs/0.151.0 (Ubuntu 24.4.0; x86_64) unknown' },
      { status: 'ready', version: '0.151.0', reportedVersion: '0.151.0', advisory: 'none' }],
  ];
  for (const [initialize, expected] of cases) {
    const diagnostics: (readonly string[] | undefined)[] = [];
    const harness = await createSeamsInstance({
      options: { onDiagnostic: ({ reasonCode, fieldPath }) => {
        if (reasonCode === 'codex_app_server_field_ignored') diagnostics.push(fieldPath);
      } },
      codex: (purpose) => purpose === 'probe' ? recordedCodex({ initialize: { result: initialize } }) : undefined,
    });
    t.after(() => harness.dispose());
    assert.deepEqual(versionReport(await harness.instance.checkReadiness()), expected, JSON.stringify(initialize));
    assert.deepEqual(diagnostics, expected.version === '0.167.2'
      ? ['version', 'codexVersion', 'server', 'user_agent'].map((field) => ['initialize', 'result', field]) : []);
  }
});

test('additive receipt diagnostics include model lists and sessions with their own Codex home', async (t) => {
  const hidden = 'native-data-never-in-additive-diagnostics';
  const model = CODEX_EFFECTIVE_CONFIGURATION.modelList.data[0];
  const modelList = { nextCursor: null, futurePage: hidden, data: [{
    ...model, futureModel: hidden,
    supportedReasoningEfforts: [{ ...model.supportedReasoningEfforts[0], futureEffort: hidden }],
  }] };
  const diagnostics: unknown[] = [];
  const paths: (readonly string[] | undefined)[] = [];
  const harness = await createSeamsInstance({
    options: {
      sessionHome: async () => ({ path: '/srv/codex-homes/receipts', release: async () => undefined }),
      onDiagnostic: (diagnostic) => {
        if (diagnostic.reasonCode !== 'codex_app_server_field_ignored') return;
        paths.push(diagnostic.fieldPath);
        diagnostics.push(diagnostic);
      },
    },
    codex: (purpose) => purpose === 'session'
      ? recordedCodex({ initialize: { result: { userAgent: NEWER_USER_AGENT, futureSession: hidden } } })
      : recordedCodex({ 'model/list': { result: modelList } }),
  });
  t.after(() => harness.dispose());
  assert.equal((await harness.instance.checkReadiness()).status, 'ready');
  const catalog = await harness.instance.configuration!.listConfiguration();
  assert.ok(JSON.stringify(catalog).includes(model.model));
  const session = await harness.instance.adapter.createSession(codexSessionInput(harness));
  await session.close({ reason: 'other' });
  assert.deepEqual(new Set(paths.map((path) => JSON.stringify(path))), new Set([
    ['model/list', 'result', 'futurePage'],
    ['model/list', 'result', 'data', '*', 'futureModel'],
    ['model/list', 'result', 'data', '*', 'supportedReasoningEfforts', '*', 'futureEffort'],
    ['initialize', 'result', 'futureSession'],
  ].map((path) => JSON.stringify(path))));
  assert.ok(!JSON.stringify(diagnostics).includes(hidden));
});
