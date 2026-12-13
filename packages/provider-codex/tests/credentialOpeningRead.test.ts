// ------------------------------------------------------------------------------------------------
//                credentialOpeningRead.test.ts - One configuration read per opening, one wait, one hold and one budget - Dependencies: seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexAppServerPurpose } from '../src/node/processTransport.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

/** Named only by the configuration the process's own read returns. */
const LEARNED = 'mcp-bearer-synthetic-0123456789abcdef';
const NAMING = { config: { mcp_servers: { test: { bearer_token_env_var: 'STARTUP_BEARER' } } } };
const UNREAD = 'codex_app_server_configuration_unread';
const TRUNCATED = 'codex_app_server_held_stderr_truncated';
const MIB = 1024 * 1024;
/** Codex answers a slow read after this, past what is left of a 1 s start time when `initialize` takes 900 ms, within its own wait. */
const ANSWER_MS = 200;

const codes = (diagnostics: readonly CodexProviderDiagnostic[]) => diagnostics.map(({ reasonCode }) => reasonCode);
const after = (ms: number, work: () => void) => { setTimeout(work, ms); };

type Script = (method: string, id: unknown, codex: ScriptedCodexProcess, at: number) => boolean;

/** A Codex whose `script` answers what it covers, the recordings the rest; `at` is the time since spawn. */
function scripted(script: Script): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  const spawned = Date.now();
  return createScriptedCodexProcess([], (message, codex) => {
    if ('method' in message && 'id' in message && script(message.method, message.id, codex, Date.now() - spawned)) return;
    for (const reply of respond(message)) codex.push(reply);
  });
}

async function instance(startMs: number, purpose: CodexAppServerPurpose, codex: ScriptedCodexProcess) {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const stderr: string[] = [];
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: {
      env: { STARTUP_BEARER: LEARNED }, limits: { processStartTimeoutMs: startMs },
      onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
      stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
    },
    codex: (spawned, index) => spawned === purpose && index === 0 ? codex : undefined,
  });
  return { fixture, diagnostics, stderr };
}

for (const variant of ['held before the read is sent', 'written while the read runs'] as const) {
  test(`the hold has no timer before the read is sent: stderr ${variant} leaves with the credential its read names replaced`, async (t) => {
    const early = variant === 'held before the read is sent';
    const codex = scripted((method, id, process) => {
      if (method === 'initialize') {
        if (early) process.writeStderr(`early ${LEARNED} x\n`);
        after(early ? 1_100 : 1_150, () => process.writeStderr(early ? `late ${LEARNED} y\n` : `during-read ${LEARNED} z\n`));
        after(early ? 1_200 : 900, () => process.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2', ...(early ? { [`early-${LEARNED}`]: true } : {}) } } as CodexAppServerInboundMessage));
        return true;
      }
      if (method === 'config/read') {
        after(early ? 600 : 603, () => process.push({ id, result: NAMING } as CodexAppServerInboundMessage));
        return true;
      }
      return false;
    });
    const { fixture, diagnostics, stderr } = await instance(2_000, 'session', codex);
    t.after(() => fixture.dispose());
    const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
    t.after(() => session.close({ reason: 'other' }));
    assert.deepEqual(stderr.join(''), early ? 'early [REDACTED] x\nlate [REDACTED] y\n' : 'during-read [REDACTED] z\n');
    assert.deepEqual(diagnostics.map(({ reasonCode, fieldPath }) => [reasonCode, fieldPath?.join('/')]),
      early ? [['codex_app_server_field_ignored', 'initialize/result/early-[REDACTED]']] : []);
  });
}

test('one hold and one byte budget per process: stderr past 1 MiB is dropped once, however many writes cross it', async (t) => {
  let readAnswered: number | undefined;
  let firstStderrAt: number | undefined;
  const codex = scripted((method, id, process) => {
    // The handshake outlasts half the start time, so a hold timed from spawn would have ended before the read.
    if (method === 'initialize') {
      process.writeStderr(Buffer.alloc(MIB + 1, 'a'));
      after(250, () => process.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } } as CodexAppServerInboundMessage));
      return true;
    }
    if (method === 'config/read') {
      process.writeStderr(Buffer.alloc(MIB + 1, 'b'));
      after(40, () => {
        readAnswered = Date.now();
        process.push({ id, result: NAMING } as CodexAppServerInboundMessage);
      });
      return true;
    }
    return false;
  });
  const diagnostics: CodexProviderDiagnostic[] = [];
  let published = 0;
  const fixture = await createSeamsInstance({
    options: {
      limits: { processStartTimeoutMs: 400 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
      stderr: (chunk) => {
        firstStderrAt ??= Date.now();
        published += chunk.length;
      },
    },
    codex: (purpose) => purpose === 'session' ? codex : undefined,
  });
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.equal(published, MIB);
  assert.ok(firstStderrAt! >= readAnswered!, 'nothing left before the read answered');
  assert.deepEqual(diagnostics.map(({ reasonCode, droppedBytes }) => [reasonCode, droppedBytes]), [[TRUNCATED, MIB + 2]]);
});

for (const operation of ['login', 'quota', 'environment'] as const) {
  test(`${operation === 'environment' ? 'an' : 'a'} ${operation} opening waits for its read from its send, however much start time the handshake used`, async (t) => {
    let readAt: number | undefined;
    let firstWork: number | undefined;
    const codex = scripted((method, id, process) => {
      if (method === 'initialize') {
        after(900, () => process.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } } as CodexAppServerInboundMessage));
        return true;
      }
      if (method === 'config/read') {
        readAt = Date.now();
        after(ANSWER_MS, () => process.push({ id, result: NAMING } as CodexAppServerInboundMessage));
        return true;
      }
      if (method !== 'configRequirements/read') firstWork ??= Date.now();
      return false;
    });
    const purpose = ({ login: 'login', quota: 'account_quota', environment: 'environment' } as const)[operation];
    const { fixture, diagnostics } = await instance(1_000, purpose, codex);
    t.after(() => fixture.dispose());
    const work = operation === 'login'
      ? (async () => {
        const authentication = fixture.instance.adapter.authentication;
        assert.ok(authentication.kind === 'supported');
        for await (const output of authentication.start({ attemptId: 'login-opening', flow: 'device_code' })) {
          if (output.kind === 'authentication' && output.progress.status === 'awaiting_user') {
            await authentication.cancel({ attemptId: 'login-opening', reason: 'user_requested' });
          }
        }
      })()
      : operation === 'quota'
        ? Promise.resolve((fixture.instance.accountQuota as { query: (input: { signal: AbortSignal }) => Promise<unknown> })
          .query({ signal: new AbortController().signal }))
        : Promise.resolve(fixture.instance.environment.kind === 'unsupported' ? undefined : fixture.instance.environment.readEnvironment({
          signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-opening-environment'),
          workingDirectory: fixture.workingDirectory, configuration: codexTestConfiguration(),
        }));
    await settleWithin(work.then(() => undefined, () => undefined), `the ${operation}`, 3_000);
    // About 100 ms of start time was left when the read was sent; its own wait, from the send, outlasted Codex's answer.
    assert.ok(firstWork !== undefined && readAt !== undefined && firstWork - readAt >= ANSWER_MS - 5, `${firstWork! - readAt!} ms`);
    assert.ok(!codes(diagnostics).includes(UNREAD), codes(diagnostics).join(', '));
  });
}

test("`Not initialized` after a successful handshake is a failed read: the opening goes on with the warning", async (t) => {
  const codex = scripted((method, id, process) => {
    if (method === 'initialize') process.writeStderr(`startup ${LEARNED} done\n`);
    if (method !== 'config/read') return false;
    process.push({ id, error: { code: -32600, message: 'Not initialized' } } as CodexAppServerInboundMessage);
    return true;
  });
  const { fixture, diagnostics, stderr } = await instance(4_000, 'session', codex);
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.deepEqual(codes(diagnostics), [UNREAD]);
  assert.equal(stderr.length, 1);
});

test('closing an opening during its read ends the read and its timer at once', async (t) => {
  const read = Promise.withResolvers<void>();
  const codex = scripted((method) => {
    if (method !== 'config/read') return false;
    read.resolve();
    return true;
  });
  const { fixture } = await instance(800, 'session', codex);
  t.after(() => fixture.dispose());
  const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
  const before = timers();
  const controller = new AbortController();
  const opening = Promise.resolve(fixture.instance.adapter.createSession({ ...codexSessionInput(fixture), signal: controller.signal }));
  void opening.catch(() => undefined);
  await settleWithin(read.promise, "the opening's read", 2_000);
  const aborted = Date.now();
  controller.abort();
  await assert.rejects(settleWithin(opening, 'the aborted opening to end', 1_000));
  assert.ok(Date.now() - aborted < 200, `ended ${Date.now() - aborted} ms after the abort`);
  await waitUntil(() => timers() <= before, 'every timer the opening started to be cleared', 150);
});
