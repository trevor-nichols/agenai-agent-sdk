import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerPurpose } from '../src/node/processTransport.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { carriedText } from './support/displayPlanting.js';
import { messageTurn, streams } from './support/displayScriptedTurns.js';
import { codexFixtureHostPath } from './support/hostInputs.js';
import { OPERATIONS, PURPOSE, runOpeningOperation, type Operation } from './support/openingOperations.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';

const WIRE = 'test-value-0000-wire-only-managed-header';
const LINE = 'Managed browser header: ';
const REMAINDER = ' visible.\n';

const actors: readonly [string, CodexAppServerPurpose, Operation | 'turn'][] = [
  ...OPERATIONS.map((operation): [string, CodexAppServerPurpose, Operation] => [operation, PURPOSE[operation], operation]),
  ['configuration scope', 'probe', 'session'],
  ['session first turn', 'session', 'turn'],
];

function wirePolicyPeer(exitAfterPolicy = false) {
  const respond = createCodexScriptResponder({ turnsByPrompt: { 'managed-policy': messageTurn([LINE + WIRE + REMAINDER]) } });
  return createScriptedCodexProcess([], (message, peer) => {
    if ('method' in message && 'id' in message) {
      if (message.method === 'initialize') {
        peer.writeStderr(LINE + WIRE + REMAINDER);
        for (const reply of respond(message)) {
          if ('result' in reply) {
            peer.push({ ...reply, result: { ...(reply.result as CodexJsonObject), [WIRE]: 'additive' } });
          } else peer.push(reply);
        }
        return;
      }
      if (message.method === 'configRequirements/read') {
        peer.push({ id: message.id, result: { requirements: { browserUse: { extension: {
          requestHeaders: [{ name: 'x-managed', value: WIRE }],
        } } } } });
        if (exitAfterPolicy) peer.exit(1);
        return;
      }
    }
    for (const reply of respond(message)) peer.push(reply);
  });
}

for (const [label, purpose, operation] of actors) {
  test(`a fresh ${label} masks wire-only policy from its own process`, async (t) => {
    const stderr: string[] = [];
    const diagnostics: unknown[] = [];
    const fixture = await createSeamsInstance({
      configuration: { credentials: 'harness-login' },
      options: {
        environmentAuthority: () => 'local',
        stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
        onDiagnostic: (value) => { diagnostics.push(value); },
      },
      codex: (actual, index) => actual === purpose && index === 0 ? wirePolicyPeer() : undefined,
    });
    t.after(() => fixture.dispose());
    let output: unknown;
    if (operation === 'turn') {
      const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
      try {
        const { outputs } = session.startTurn({ turnId: parseAgentTurnId('opening-policy-turn'), interactionMode: 'default',
          parts: [{ type: 'text', text: 'managed-policy' }] });
        const published = await Array.fromAsync(readProviderOutputs(outputs));
        assert.equal(Object.values(streams(published)).join(''), LINE + '[REDACTED]' + REMAINDER);
        output = published;
      } finally {
        await session.close({ reason: 'other' });
      }
    } else {
      output = await runOpeningOperation(operation, fixture, stderr);
      assert.ok(!(output instanceof Error), String(output));
    }
    assert.equal(stderr.join(''), LINE + '[REDACTED]' + REMAINDER);
    const published = carriedText([output, diagnostics]);
    assert.equal(published.includes(WIRE), false, published);
    assert.ok(carriedText(diagnostics).includes('[REDACTED]'));
  });
}

test('policy Codex answers before exit guards its held stderr', async (t) => {
  const stderr: string[] = [];
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: { stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); } },
    codex: () => wirePolicyPeer(true),
  });
  t.after(() => fixture.dispose());
  assert.equal((await fixture.instance.checkReadiness()).status, 'unavailable');
  assert.equal(stderr.join(''), LINE + '[REDACTED]' + REMAINDER);
});

test('a failed handshake guards local requirements in diagnostics and stderr', async (t) => {
  const browser = 'test-value-0000-handshake-browser';
  const network = 'test-value-0000-handshake-network';
  const query = 'test-value-0000-handshake-oauth';
  const requirements = codexFixtureHostPath('/etc/codex/requirements.toml')!;
  await mkdir(dirname(requirements), { recursive: true });
  await writeFile(requirements, `[[browser_use.extension.request_headers]]\nname = "x-browser"\nvalue = "${browser}"\n`
    + `[[network_proxy.header_injections]]\nhost = "fixture.invalid"\n[network_proxy.header_injections.headers]\nx-network = "${network}"\n`
    + `[config_server.oauth]\ntoken_url = "https://fixture.invalid/token?assertion=${query}"\n`);
  const native = `Local policy ${browser} ${network} ${query}`;
  const stderr: string[] = [];
  const diagnostics: unknown[] = [];
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: { stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); }, onDiagnostic: (value) => { diagnostics.push(value); } },
    codex: () => createScriptedCodexProcess([], (message, peer) => {
      if (!('method' in message && message.method === 'initialize' && 'id' in message)) return;
      peer.writeStderr(native + REMAINDER);
      peer.push({ id: message.id, error: { code: -32603, message: native, data: { detail: native } } } as CodexAppServerInboundMessage);
    }),
  });
  t.after(() => fixture.dispose());
  const readiness = await fixture.instance.checkReadiness();
  assert.equal(readiness.status, 'unavailable');
  assert.equal(stderr.join(''), 'Local policy [REDACTED] [REDACTED] [REDACTED]' + REMAINDER);
  const published = carriedText([readiness, diagnostics]);
  assert.ok(published.includes('Local policy [REDACTED] [REDACTED] [REDACTED]'), published);
  for (const secret of [browser, network, query]) assert.equal(published.includes(secret), false, published);
});
