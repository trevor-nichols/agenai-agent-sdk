import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentProviderKey, parseAgentSessionId, type AgentEvent } from '@agen-ai/agent-protocol';

import { createCodexProviderDriver } from '../src/node/index.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createCodexScriptState, createScriptedCodexProcess } from '../src/testing/index.js';
import { providerOutputIterator, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { protocolTurn } from './support/protocolSession.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const TURN = 'turn-real-pipe';
const ITEM = 'item-real-pipe';
const SECRET = 'test-value-node-pipe-0123456789abcdef';
const program = `
  import { createInterface } from 'node:readline';
  createInterface({ input: process.stdin }).on('line', (line) => process.send(JSON.parse(line)));
  process.on('message', (text) => process.stdout.write(text));
`;

const frame = (message: CodexAppServerInboundMessage) => `${JSON.stringify(message)}\n`;
const BUFFER_STATES = ['empty', 'node-buffered', 'decoder-split', 'queue-full'] as const;

test('close guards every complete frame from each real stdout buffering state', async (t) => {
  let states = 0;
  for (const state of BUFFER_STATES) await t.test(state, async (t) => {
    const work = await realpath(await mkdtemp(join(tmpdir(), 'codex-real-pipe-')));
    t.after(() => rm(work, { recursive: true, force: true }));
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { TMPDIR: tmpdir(), HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME },
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const stdout = child.stdout;
    assert.ok(stdout && child.stdin && child.stderr);
    const text: string[] = [];
    const reasons: string[] = [];
    const driver = createCodexProviderDriver({
      onDiagnostic(diagnostic) { reasons.push(diagnostic.reasonCode); },
      displayPolicy(value, context) {
        if (context.field === 'command_output') {
          assert.equal(child.signalCode, null);
          text.push(value);
        }
        return value;
      },
      spawn(_binary, _args, options) {
        const respond = createCodexScriptResponder({}, createCodexScriptState());
        if (options.purpose === 'probe') {
          return createScriptedCodexProcess([], (message, peer) => {
            for (const result of respond(message)) peer.push(result);
          }).process;
        }
        child.on('message', (raw) => {
          const message = raw as CodexAppServerOutboundMessage;
          if ('method' in message && 'id' in message && message.method === 'turn/start') {
            const threadId = String(message.params?.threadId);
            const turn = { id: TURN, items: [], status: 'inProgress' };
            child.send(frame({ id: message.id, result: { turn } }) + frame({ method: 'turn/started', params: { threadId, turn } }));
          } else {
            for (const result of respond(message)) child.send(frame(result));
          }
        });
        return child as ChildProcessWithoutNullStreams;
      },
    });
    const instance = await driver.materialize({ providerKey: parseAgentProviderKey('codex'), instanceId: parseAgentInstanceId('real-pipe'),
      driverConfiguration: { binaryPath: process.execPath, catalogWorkingDirectory: work, env: { CODEX_ACCESS_TOKEN: SECRET } } });
    t.after(() => instance.dispose());
    const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('real-pipe'), workingDirectory: work,
      configuration: codexTestConfiguration(), onBindingCreated() {} });
    const threadId = session.binding.conversationId;
    const reader = providerOutputIterator(session.startTurn(protocolTurn('real-pipe')).outputs);
    const started = await settleWithin(reader.next(), 'the native turn start');
    assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');

    let received = 0;
    stdout.on('data', (chunk: Buffer) => { received += chunk.length; });
    const member = { threadId, turnId: TURN };
    const item = { id: ITEM, type: 'commandExecution', command: 'printf line' };
    const start = frame({ method: 'item/started', params: { ...member, item: { ...item, status: 'inProgress' } } });
    const delta = (value: string) => frame({ method: 'item/commandExecution/outputDelta', params: { ...member, itemId: ITEM, delta: value } });
    const terminal = frame({ method: 'item/completed', params: { ...member, item: { ...item, status: 'declined', exitCode: 130, durationMs: 9 } } })
      + frame({ method: 'turn/completed', params: { threadId, turn: { id: TURN, status: 'interrupted', items: [] } } });
    const outputs: AgentEvent[] = [];
    let expected: string[];
    if (state === 'empty') {
      expected = ['1\n'];
      child.send(start + delta(expected[0]!));
      while (!outputs.some((event) => event.type === 'content.delta')) {
        const next = await settleWithin(reader.next(), 'the already-drained output');
        assert.ok(!next.done && next.value.kind === 'event');
        outputs.push(next.value.event);
      }
      assert.equal(stdout.readableLength, 0);
    } else {
      const deltas = Array.from({ length: state === 'queue-full' ? 32_900 : 2 }, (_, index) => `${index}\n`);
      const head = start + deltas.map(delta).join('');
      const secret = delta(`key ${SECRET}\n`);
      const split = secret.indexOf(SECRET) + 8;
      const first = state === 'decoder-split' ? head + secret.slice(0, split) : state === 'queue-full' ? head : '';
      const last = state === 'decoder-split' ? secret.slice(split) + terminal
        : (state === 'node-buffered' ? head : '') + secret + terminal;
      if (first) child.send(first);
      if (state === 'queue-full') await waitUntil(() => stdout.isPaused(), 'Codex stdout to pause at the actual queue bound', 25_000);
      else if (first) await waitUntil(() => received === Buffer.byteLength(first), 'the first half to enter the decoder');
      stdout.pause();
      child.send(last);
      const bytes = Buffer.byteLength(first + last);
      await waitUntil(() => {
        stdout.read(0);
        return received + stdout.readableLength === bytes;
      }, 'the complete native tail to reach Node’s readable buffer', 25_000);
      assert.ok(stdout.readableLength >= Buffer.byteLength(last));
      expected = [...deltas, 'key [REDACTED]\n'];
    }

    await settleWithin(session.close({ reason: 'idle' }), 'close without resuming the application reader', 25_000);
    const resume = async () => {
      for await (const output of { [Symbol.asyncIterator]: () => reader }) if (output.kind === 'event') outputs.push(output.event);
    };
    if (state === 'empty') await assert.rejects(resume, /client is closed/u);
    else await resume();
    assert.deepEqual(text, expected);
    assert.deepEqual(outputs.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), expected);
    assert.deepEqual(reasons.filter((reason) => reason === 'codex_app_server_stdout_fragment_discarded'), []);
    const settled = outputs.filter((event) => event.type === 'item.completed');
    assert.equal(settled.length, 1);
    if (state !== 'empty') {
      assert.equal(settled[0]?.payload.status, 'canceled');
      assert.deepEqual(settled[0]?.payload.itemKind === 'command_execution' && settled[0].payload.details,
        { commandSummary: item.command, exitCode: 130, durationMs: 9 });
      const last = outputs.at(-1);
      assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'canceled');
    }
    states++;
  });
  assert.equal(states, 4);
});
