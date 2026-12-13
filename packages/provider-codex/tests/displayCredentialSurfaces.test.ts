// ------------------------------------------------------------------------------------------------
//                displayCredentialSurfaces.test.ts - The configured key is never published by the catalog, environment, readiness or diagnostics - Dependencies: displayCredentialInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonValue } from '../src/node/protocol.js';
import { codexSessionInput } from './support/codexHarness.js';
import { CONFIGURED_API_KEY, CREDENTIAL_POLICIES, REDACTED, withCredentialInstance } from './support/displayCredentialInstance.js';
import { reviewSkill, skillsList } from './support/environmentFixture.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const QUOTED = `quotes ${CONFIGURED_API_KEY} as written`;
const SHOWN = `quotes ${REDACTED} as written`;
const result = (request: CodexAppServerRequest, value: CodexJsonValue) =>
  ({ id: request.id, result: value }) as CodexAppServerInboundMessage;
const leaks = (value: unknown) => JSON.stringify(value).includes(CONFIGURED_API_KEY);

const MODEL_LIST = {
  data: [{
    id: 'probe-model', model: 'probe-model', displayName: 'Probe Model', description: `Model that ${QUOTED}.`, hidden: false,
    isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium.' }],
  }],
  nextCursor: null,
};
const configRead = (logDirectory: string) => ({
  config: { approval_policy: null, approvals_reviewer: null, model: null, model_reasoning_effort: null, sandbox_mode: null, log_dir: logDirectory },
  origins: {},
});
/** A JSON-RPC error whose message and data quote the key, as an upstream body Codex forwards does. */
const MODEL_REFUSAL = { code: -32_603, message: `model refresh failed: ${QUOTED}`, data: { body: `upstream ${QUOTED}` } };

function skillsAnswer(request: CodexAppServerRequest): CodexAppServerInboundMessage {
  const [cwd] = Array.isArray(request.params?.cwds) ? request.params.cwds : [];
  const workingDirectory = typeof cwd === 'string' ? cwd : '/';
  return result(request, skillsList(workingDirectory, [reviewSkill(workingDirectory, { description: `Review that ${QUOTED}.` })]));
}

for (const [name, policyCase] of Object.entries(CREDENTIAL_POLICIES)) {
  test(`with ${name}, a catalog description quoting the configured key shows it replaced`, async () => {
    const seen: string[] = [];
    const { policy, shown } = policyCase(seen);
    const catalog = await withCredentialInstance({
      ...(policy === undefined ? {} : { policy }), answers: { 'model/list': (request) => result(request, MODEL_LIST) },
    }, ({ instance }) => instance.configuration!.listConfiguration());
    const model = catalog.fields.find((field) => field.key === 'model');
    const option = model?.fieldKind === 'single_select' ? model.options.find((candidate) => candidate.optionId === 'probe-model') : undefined;
    assert.equal(option?.description, shown(`Model that ${SHOWN}.`));
    assert.equal(leaks(catalog), false);
    assert.deepEqual(seen.filter((value) => value.includes(CONFIGURED_API_KEY)), []);
  });

  test(`with ${name}, skill metadata quoting the configured key shows it replaced`, async () => {
    const seen: string[] = [];
    const { policy, shown } = policyCase(seen);
    const snapshot = await withCredentialInstance({
      ...(policy === undefined ? {} : { policy }), answers: { 'skills/list': skillsAnswer },
    }, async ({ instance, workingDirectory }) => {
      if (instance.environment.kind === 'unsupported') throw new Error('Codex instances read their environment.');
      return instance.environment.readEnvironment({
        signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-credential-environment'),
        workingDirectory, configuration: codexTestConfiguration(),
      });
    });
    assert.ok(snapshot.content.kind === 'available');
    assert.deepEqual(snapshot.content.catalog.content.map(({ summary }) => summary), [shown(`Review that ${SHOWN}.`)]);
    assert.equal(leaks(snapshot), false);
    assert.deepEqual(seen.filter((value) => value.includes(CONFIGURED_API_KEY)), []);
  });

  test(`with ${name}, readiness data from a Codex error quoting the configured key shows it replaced`, async () => {
    const seen: string[] = [];
    const { policy, shown } = policyCase(seen);
    const readiness = await withCredentialInstance({
      ...(policy === undefined ? {} : { policy }), answers: { 'model/list': (request) => ({ id: request.id, error: MODEL_REFUSAL }) },
    }, ({ instance }) => instance.checkReadiness());
    assert.deepEqual(JSON.parse(JSON.stringify(readiness.diagnostics)).data.modelProbeError, {
      method: 'model/list', code: MODEL_REFUSAL.code, message: shown(`model refresh failed: ${SHOWN}`), data: { body: shown(`upstream ${SHOWN}`) },
    });
    assert.equal(leaks(readiness), false);
    assert.deepEqual(seen.filter((value) => value.includes(CONFIGURED_API_KEY)), []);
  });
}

test('readiness preserves each native error-data value when redacted keys collide', async () => {
  const readiness = await withCredentialInstance({
    answers: { 'model/list': ({ id }) => ({ id, error: {
      ...MODEL_REFUSAL,
      data: {
        [CONFIGURED_API_KEY]: 'first native value',
        [CONFIGURED_API_KEY.slice(0, -1)]: 'second native value',
        [`${REDACTED}#2`]: 'ordinary key',
        nested: { [CONFIGURED_API_KEY]: 'nested first', [CONFIGURED_API_KEY.slice(0, -1)]: 'nested second' },
      },
    } }) },
  }, ({ instance }) => instance.checkReadiness());
  assert.equal(readiness.reason?.code, 'codex_model_probe_unavailable');
  assert.deepEqual(JSON.parse(JSON.stringify(readiness.diagnostics)).data.modelProbeError.data, {
    [REDACTED]: 'first native value',
    [`${REDACTED}#3`]: 'second native value',
    [`${REDACTED}#2`]: 'ordinary key',
    nested: { [REDACTED]: 'nested first', [`${REDACTED}#2`]: 'nested second' },
  });
  assert.equal(leaks(readiness), false);
});

test("readiness data from a launcher error quoting the key Codex was given shows it replaced, with no policy", async () => {
  const launcher = new Error(`docker run --env OPENAI_API_KEY=${CONFIGURED_API_KEY} ghcr.io/openai/codex app-server exited with 125`);
  const readiness = await withCredentialInstance({ spawnFailure: { purpose: 'probe', error: launcher } }, ({ instance }) => instance.checkReadiness());
  assert.equal(JSON.parse(JSON.stringify(readiness.diagnostics)).data.message,
    `docker run --env OPENAI_API_KEY=${REDACTED} ghcr.io/openai/codex app-server exited with 125`);
  assert.equal(leaks(readiness), false);
});

test('readiness data from a broken pipe quoting the key Codex was given, under the account probe, shows it replaced', async () => {
  const pipe = new Error(`write EPIPE: docker exec --env OPENAI_API_KEY=${CONFIGURED_API_KEY} codex app-server`);
  const readiness = await withCredentialInstance({ writeFailure: { method: 'account/read', error: pipe } }, ({ instance }) => instance.checkReadiness());
  assert.equal(JSON.parse(JSON.stringify(readiness.diagnostics)).data.accountProbeError.message,
    `write EPIPE: docker exec --env OPENAI_API_KEY=${REDACTED} codex app-server`);
  assert.equal(leaks(readiness), false);
});

test('a diagnostic names a log directory that contains the configured key with the key replaced, with no policy', async () => {
  const diagnostics: ProviderDiagnostic[] = [];
  await withCredentialInstance({
    answers: { 'config/read': (request) => result(request, configRead(`/var/log/codex-${CONFIGURED_API_KEY}`)) },
    spawnFailure: { purpose: 'session', error: new Error('The launcher is unavailable.') },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }, async ({ instance, workingDirectory }) => {
    await instance.configuration!.listConfiguration();
    await settleWithin(Promise.resolve(instance.adapter.createSession(codexSessionInput({ workingDirectory }))).then(() => undefined, () => undefined),
      'the session opening to fail');
  });
  assert.deepEqual(diagnostics.map(({ reasonCode, harnessLogs }) => ({ reasonCode, harnessLogs })),
    [{ reasonCode: 'codex_app_server_spawn_failed', harnessLogs: [`/var/log/codex-${REDACTED}`] }]);
});

/** Every text an error carries to the application: its message, stack, data, and those of its causes. */
function errorTexts(error: unknown, seen = new Set<unknown>()): string {
  if (error === null || typeof error !== 'object' || seen.has(error)) return typeof error === 'string' ? error : '';
  seen.add(error);
  return Object.getOwnPropertyNames(error).map((key) => {
    const value = (error as Record<string, unknown>)[key];
    return typeof value === 'object' ? errorTexts(value, seen) : String(value);
  }).join('\n');
}

test("Codex's JSON-RPC error quoting the key reaches the application without it", async () => {
  const refused = (request: CodexAppServerRequest): CodexAppServerInboundMessage => ({ id: request.id, error: {
    code: -32603, message: `thread/start failed: Incorrect API key provided: ${CONFIGURED_API_KEY}`,
    data: { body: `{"error":{"message":"Incorrect API key provided: ${CONFIGURED_API_KEY}"}}`, keys: [CONFIGURED_API_KEY] },
  } });
  await withCredentialInstance({ answers: { 'thread/start': refused } }, async ({ instance, workingDirectory }) => {
    const opening = Promise.resolve(instance.adapter.createSession(codexSessionInput({ workingDirectory })));
    const error: unknown = await settleWithin(opening.then(() => assert.fail('the session opened'), (reason: unknown) => reason), 'the opening to fail');
    const texts = errorTexts(error);
    assert.equal(texts.includes(CONFIGURED_API_KEY), false);
    assert.ok(texts.includes(`Incorrect API key provided: ${REDACTED}`));
  });
});
