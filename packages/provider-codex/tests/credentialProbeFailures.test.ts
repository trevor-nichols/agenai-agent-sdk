// ------------------------------------------------------------------------------------------------
//                credentialProbeFailures.test.ts - A probe's failure leaves through the guard, after its read or with the warning - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { carriedText, PLANTED_CREDENTIALS, withPlantingInstance, type PlantingInstance } from './support/displayPlanting.js';

/** Learned only from Codex's `config/read`. */
const LEARNED = PLANTED_CREDENTIALS.bearerVariable;
/** Known from spawn: a refused handshake reads no configuration, so only such a credential is replaced then. */
const KNOWN = PLANTED_CREDENTIALS.codexApiKey;
const UNREAD = 'codex_app_server_configuration_unread';
const WARNINGS = ['codex_app_server_configuration_hold_expired', UNREAD, 'codex_app_server_configuration_unread_at_exit'];

const methods = (codex: ScriptedCodexProcess) => codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []);
const reasonCodes = (codex: PlantingInstance) => codex.callbacks.flatMap((value) => {
  const code = (value as { readonly reasonCode?: unknown }).reasonCode;
  return typeof code === 'string' ? [code] : [];
});
const secretFor = (method: string) => method === 'initialize' ? KNOWN : LEARNED;

/** Codex refuses `method` with its own text naming a credential. */
const refusing = (method: string, id: unknown) => ({ id, error: {
  code: -32603, message: `${method} is unavailable upstream for ${secretFor(method)}`, data: { detail: `upstream echoed ${secretFor(method)}` },
} }) as CodexAppServerInboundMessage;

type React = (message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess) => readonly CodexAppServerInboundMessage[] | undefined;

/** The first process refuses `method`; later processes answer. */
function firstRefuses(method: string): React {
  let first: ScriptedCodexProcess | undefined;
  return (message, codex) => {
    first ??= codex;
    if (codex !== first || !('method' in message && 'id' in message)) return undefined;
    return message.method === method ? [refusing(method, message.id)] : undefined;
  };
}

function assertGuarded(published: unknown, secret: string): void {
  const text = carriedText(published);
  assert.ok(!text.includes(secret.slice(0, Math.ceil(secret.length / 2))), text);
  assert.ok(text.includes('[REDACTED]'), text);
}

/** A refused handshake sends no read and starts no other process, and says the configuration went unread. */
function assertProcesses(codex: PlantingInstance, method: string): void {
  assert.equal(codex.processes.length, 1);
  assert.equal(methods(codex.processes[0]!).includes('config/read'), method !== 'initialize');
  assert.deepEqual(reasonCodes(codex).filter((code) => WARNINGS.includes(code)), method === 'initialize' ? [UNREAD] : []);
}

test("readiness that fails publishes Codex's text through the guard, after its read or with the warning", async (t) => {
  for (const method of ['initialize', 'account/read', 'model/list']) {
    for (const harnessLogin of [false, true]) {
      await t.test(`${method} ${harnessLogin ? 'harness login' : 'api key'}`, () => withPlantingInstance(
        { harnessLogin, react: firstRefuses(method) },
        async (codex) => {
          assertGuarded(await codex.instance.checkReadiness(), secretFor(method));
          assertProcesses(codex, method);
        },
      ));
    }
  }
});

test("a catalog probe that fails throws Codex's text through the guard, after its read or with the warning", async (t) => {
  for (const method of ['initialize', 'model/list']) {
    await t.test(method, () => withPlantingInstance({ react: firstRefuses(method) }, async (codex) => {
      const failure = await Promise.resolve(codex.instance.configuration!.listConfiguration()).then(() => undefined, (error: unknown) => error);
      assert.ok(failure instanceof Error);
      assertGuarded(failure, secretFor(method));
      assertProcesses(codex, method);
    }));
  }
});
