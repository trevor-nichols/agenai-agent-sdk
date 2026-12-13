// ------------------------------------------------------------------------------------------------
//                credentialStartupPlanting.test.ts - Startup output of every probe and session process, replayed through the planting driver - Dependencies: displayPlanting, plantedTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, type ScriptedCodexProcess } from '../src/testing/index.js';
import { PLANTED_CREDENTIALS, withPlantingInstance, type PlantingInstance, type PlantingInstanceInput } from './support/displayPlanting.js';
import { scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

/** Learned only from Codex's `config/read`; the environment's `CODEX_API_KEY` is known from the start. */
const LEARNED = PLANTED_CREDENTIALS.bearerVariable;
const KNOWN = PLANTED_CREDENTIALS.codexApiKey;
const TURNS = { startup: scriptedTurn([]) };

type Operation = (codex: PlantingInstance) => Promise<unknown>;
const OPERATIONS: Readonly<Record<string, Operation>> = {
  session: async (codex) => assert.equal((await playTurn(codex, 'startup')).failure, undefined),
  readiness: async (codex) => assert.equal((await codex.instance.checkReadiness()).status, 'ready'),
  catalog: async (codex) => codex.instance.configuration!.listConfiguration(),
  account: async (codex) => codex.instance.authenticationState!.read(),
  /** Nothing has read the instance's configuration, so a probe of its own reads it before the quota process starts. */
  quota: async ({ instance }) => {
    assert.equal(instance.accountQuota.kind, 'query_and_observe');
    if (instance.accountQuota.kind === 'query_and_observe') await instance.accountQuota.query({ signal: new AbortController().signal });
  },
};

/** Each operation on each credential route; quota reads start Codex only for its own login. */
async function eachProcessKind(t: TestContext, input: PlantingInstanceInput, check: (codex: PlantingInstance) => void): Promise<void> {
  for (const harnessLogin of [false, true]) {
    for (const [name, operation] of Object.entries(OPERATIONS)) {
      if (name === 'quota' && !harnessLogin) continue;
      await t.test(`${harnessLogin ? 'harness login' : 'api key'} ${name}`, () => withPlantingInstance({ ...input, harnessLogin }, async (codex) => {
        await operation(codex);
        assert.ok(codex.processes.length > 0);
        check(codex);
      }));
    }
  }
}

function ignoredPaths(codex: PlantingInstance): unknown[] {
  return codex.callbacks.flatMap((value) => {
    const diagnostic = value as { readonly reasonCode?: unknown; readonly fieldPath?: unknown };
    return diagnostic.reasonCode === 'codex_app_server_field_ignored' ? [diagnostic.fieldPath] : [];
  });
}

test('every process reports a receipt field named after a configured credential with the credential replaced', async (t) => {
  const initialize = (request: { readonly id: unknown }) => ({ id: request.id, result: {
    userAgent: 'codex_cli_rs/0.167.2', [`early-${LEARNED}`]: true, [`env-${KNOWN}`]: true,
  } }) as CodexAppServerInboundMessage;
  await eachProcessKind(t, { turnsByPrompt: TURNS, answers: { initialize } }, (codex) => {
    assert.deepEqual(ignoredPaths(codex), codex.processes.flatMap(() => [
      ['initialize', 'result', 'early-[REDACTED]'], ['initialize', 'result', 'env-[REDACTED]'],
    ]));
  });
});

test('a field added to every listed model is reported once per probe, with the credential replaced', async (t) => {
  const listed = (request: { readonly id: unknown }) => ({ id: request.id, result: {
    data: CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map((model) => ({ ...model, [`m-${LEARNED}`]: true })), nextCursor: null,
  } }) as CodexAppServerInboundMessage;
  assert.ok(CODEX_EFFECTIVE_CONFIGURATION.modelList.data.length > 1);
  for (const name of ['catalog', 'readiness']) {
    await t.test(name, () => withPlantingInstance({ answers: { 'model/list': listed } }, async (codex) => {
      await OPERATIONS[name]!(codex);
      assert.deepEqual(ignoredPaths(codex), [['model/list', 'result', 'data', '*', 'm-[REDACTED]']]);
    }));
  }
});

test('stderr every process writes before its configuration read leaves with the credentials replaced', async (t) => {
  const react = (message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess) => {
    if ('method' in message && message.method === 'initialize') codex.writeStderr(`startup header ${LEARNED} ${KNOWN} done\n`);
    return undefined;
  };
  await eachProcessKind(t, { turnsByPrompt: TURNS, react }, (codex) => {
    assert.equal(codex.stderr.join(''), 'startup header [REDACTED] [REDACTED] done\n'.repeat(codex.processes.length));
  });
});
