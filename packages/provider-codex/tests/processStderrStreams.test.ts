// ------------------------------------------------------------------------------------------------
//                processStderrStreams.test.ts - Each Codex process writes stderr to its own credential stream - Dependencies: credentials, scripted Codex process
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { finished } from 'node:stream/promises';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { createCodexCredentialStderr } from '../src/node/credentialStderr.js';
import type { CodexStderrSink } from '../src/node/diagnostics.js';
import { createCodexAppServerProcessTransport } from '../src/node/processTransport.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { waitUntil } from './support/protocolSession.js';

const KEY = 'sk-proj-stderr-streams-4b7e1d';

function transportFor(codex: ScriptedCodexProcess, stderr: CodexStderrSink) {
  return createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: '/usr/local/bin/codex', workingDirectory: '/workspace', env: {},
    spawner: () => codex.process, stderr,
  });
}

/** A process's held tail is written when its stderr closes, which can follow the transport's close. */
async function stderrClosed(codex: ScriptedCodexProcess): Promise<void> {
  await finished(codex.process.stderr, { signal: AbortSignal.timeout(5_000) });
}

function credentialStderr() {
  const received: Buffer[] = [];
  const sink = createCodexCredentialStderr((chunk) => { received.push(Buffer.from(chunk)); }, createCodexCredentialSet({ values: [KEY] }))!;
  return { sink, text: () => Buffer.concat(received).toString() };
}

test('a credential Codex splits across stderr chunks is replaced, and a tail that never became one arrives when stderr closes', async () => {
  const { sink, text } = credentialStderr();
  const codex = createScriptedCodexProcess();
  const transport = transportFor(codex, sink);

  codex.writeStderr(`401 Unauthorized: Incorrect API key provided: ${KEY.slice(0, 9)}`);
  codex.writeStderr(`${KEY.slice(9)} was rejected\n`);
  codex.writeStderr(KEY.slice(0, 6));
  await waitUntil(() => text().endsWith('rejected\n'), 'the replaced line');
  assert.equal(text(), '401 Unauthorized: Incorrect API key provided: [REDACTED] was rejected\n');

  await transport.close();
  await stderrClosed(codex);
  assert.equal(text(), `401 Unauthorized: Incorrect API key provided: [REDACTED] was rejected\n${KEY.slice(0, 6)}`);
});

test('a stderr cut releases a prefix below half but protects one at the threshold', async () => {
  const half = Math.ceil(KEY.length / 2);
  for (const length of [half - 1, half]) {
    const { sink, text } = credentialStderr();
    const codex = createScriptedCodexProcess();
    const transport = transportFor(codex, sink);
    codex.writeStderr(`line: ${KEY.slice(0, length)}`);
    assert.equal(text(), 'line: ');
    await transport.close();
    await stderrClosed(codex);
    assert.equal(text(), `line: ${length === half ? '[REDACTED]' : KEY.slice(0, length)}`);
  }
});

test('two Codex processes never complete each other\'s credential, and each guards its own start (D56 rule (4))', async () => {
  const { sink, text } = credentialStderr();
  const first = createScriptedCodexProcess();
  const second = createScriptedCodexProcess();
  const firstTransport = transportFor(first, sink);
  const secondTransport = transportFor(second, sink);

  first.writeStderr(`first: ${KEY.slice(0, 10)}`);
  second.writeStderr(`${KEY.slice(10)} second\n`);
  await waitUntil(() => text().includes('second'), 'the second process\'s line');
  await firstTransport.close();
  await secondTransport.close();
  await Promise.all([stderrClosed(first), stderrClosed(second)]);

  // The second process's stderr is a native value of its own, whose start holds more than half the key's end.
  assert.equal(text(), `first: [REDACTED] second\n${KEY.slice(0, 10)}`);
});


test('stderr settlement guards a whole or half-length nested credential at every split', async () => {
  const inner = 'test-value-0000-inner';
  const credentials = createCodexCredentialSet({ env: {
    CODEX_ACCESS_TOKEN: `zz-${inner}-abcdef-0123456789-long-extra-tail`, CODEX_API_KEY: inner,
  } });
  const half = Math.ceil(inner.length / 2);
  let cases = 0;
  for (const length of [half - 1, half, half + 1, inner.length - 1, inner.length]) {
    const prefix = inner.slice(0, length);
    for (let split = 1; split <= length; split++) {
      const received: Buffer[] = [];
      const sink = createCodexCredentialStderr((chunk) => { received.push(Buffer.from(chunk)); }, credentials)!;
      const codex = createScriptedCodexProcess();
      const transport = transportFor(codex, sink);
      try {
        codex.writeStderr(`log zz-${prefix.slice(0, split)}`);
        codex.writeStderr(prefix.slice(split));
        assert.equal(Buffer.concat(received).toString(), 'log ');
      } finally {
        await transport.close();
        await stderrClosed(codex);
      }
      assert.equal(Buffer.concat(received).toString(), `log zz-${length >= half ? '[REDACTED]' : prefix}`, `length ${length}, split ${split}`);
      cases++;
    }
  }
  assert.equal(cases, 74);
});
