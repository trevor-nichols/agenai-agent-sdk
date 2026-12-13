// ------------------------------------------------------------------------------------------------
//                credentialStartupOutput.test.ts - Stderr and diagnostics wait for each process's own configuration read - Dependencies: seamsInstance, codexHarness, providerExecutionReader
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';

const LEARNED = 'mcp-bearer-synthetic-0123456789abcdef';
const KNOWN = 'environment-key-synthetic-0123456789abcdef';
const CONFIG = { config: { mcp_servers: { test: { bearer_token_env_var: 'STARTUP_BEARER' } } } };
const MODEL = CODEX_EFFECTIVE_CONFIGURATION.modelList.data[0];

for (const output of ['stderr', 'diagnostics'] as const) {
  test(`startup ${output} waits for the process's own configuration`, async (t) => {
    for (const operation of ['readiness', 'catalog', 'account', 'session'] as const) {
      await t.test(operation, async (t) => {
        const stderr: string[] = [];
        const diagnostics: CodexProviderDiagnostic[] = [];
        const beforeReply: (readonly [string, number])[] = [];
        const fixture = await createSeamsInstance({
          options: {
            env: { STARTUP_BEARER: LEARNED, CODEX_API_KEY: KNOWN },
            stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
            onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
            ...(operation === 'session' ? { sessionHome: async () => ({ path: '/srv/codex-startup-test', release: async () => undefined }) } : {}),
          },
          codex: (purpose) => {
            const observe = operation === 'session' ? purpose === 'session' : purpose === 'probe';
            if (!observe) return undefined;
            const respond = createCodexScriptResponder({});
            return createScriptedCodexProcess([], (message, codex) => {
              if ('method' in message && 'id' in message) {
                if (message.method === 'initialize') {
                  codex.writeStderr(`startup ${LEARNED.slice(0, 12)}`);
                  codex.writeStderr(`${LEARNED.slice(12)} and ${KNOWN} done\n`);
                  codex.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2', [`early-${LEARNED}`]: true } });
                  return;
                }
                if (message.method === 'model/list') {
                  const added = { ...MODEL, [`m-${LEARNED}`]: true };
                  codex.push({ id: message.id, result: { data: [added, { ...added, id: 'other-model', model: 'other-model' }], nextCursor: null } });
                  return;
                }
                if (message.method === 'config/read') {
                  beforeReply.push([stderr.join(''), diagnostics.length]);
                  codex.push({ id: message.id, result: CONFIG });
                  return;
                }
              }
              for (const reply of respond(message)) codex.push(reply);
            });
          },
        });
        t.after(() => fixture.dispose());
        if (operation === 'readiness') assert.equal((await fixture.instance.checkReadiness()).status, 'ready');
        else if (operation === 'catalog') assert.ok((await fixture.instance.configuration!.listConfiguration()).fields.length);
        else if (operation === 'account') assert.equal((await fixture.instance.authenticationState!.read()).status, 'authenticated');
        else {
          const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
          await session.close({ reason: 'other' });
        }
        if (output === 'stderr') {
          assert.equal(stderr.join(''), 'startup [REDACTED] and [REDACTED] done\n');
          assert.deepEqual(beforeReply.map(([bytes]) => bytes), ['']);
        } else {
          assert.deepEqual(diagnostics.map(({ fieldPath }) => fieldPath), [
            ['initialize', 'result', 'early-[REDACTED]'],
            ...(operation === 'readiness' || operation === 'catalog' ? [['model/list', 'result', 'data', '*', 'm-[REDACTED]']] : []),
          ]);
          assert.deepEqual(beforeReply.map(([, count]) => count), [0]);
        }
      });
    }
  });
}

test('startup stderr is guarded on configuration failure, unsupported reads and early exit', async (t) => {
  for (const outcome of ['failed', 'unsupported', 'exited'] as const) {
    await t.test(outcome, async (t) => {
      const published: string[] = [];
      const diagnostics: string[] = [];
      let beforeRead: string | undefined;
      const fixture = await createSeamsInstance({
        options: {
          env: { CODEX_API_KEY: KNOWN }, stderr: (chunk) => { published.push(Buffer.from(chunk).toString()); },
          onDiagnostic: ({ reasonCode }) => { diagnostics.push(reasonCode); },
        },
        codex: () => {
          const respond = createCodexScriptResponder({});
          return createScriptedCodexProcess([], (message, codex) => {
            if ('method' in message && 'id' in message) {
              if (message.method === 'initialize') {
                codex.writeStderr(`fatal ${KNOWN} done\n`);
                if (outcome === 'exited') {
                  codex.exit(3);
                  return;
                }
              }
              if (message.method === 'config/read') {
                beforeRead ??= published.join('');
                codex.push({ id: message.id, error: outcome === 'failed'
                  ? { code: -32603, message: 'Invalid configuration.' }
                  : { code: -32601, message: 'Method not found.' } });
                return;
              }
            }
            for (const reply of respond(message)) codex.push(reply);
          });
        },
      });
      t.after(() => fixture.dispose());
      const readiness = await fixture.instance.checkReadiness();
      assert.equal(readiness.status, outcome === 'exited' ? 'unavailable' : 'ready');
      assert.equal(beforeRead, outcome === 'exited' ? undefined : '');
      assert.equal(published.join(''), 'fatal [REDACTED] done\n');
      // An exit before the read leaves through the guard with what is known, and says the read never answered.
      assert.equal(diagnostics.includes('codex_app_server_configuration_unread_at_exit'), outcome === 'exited');
      assert.ok(!diagnostics.includes('codex_app_server_configuration_hold_expired'));
    });
  }
});

test("held stderr past the budget is dropped, never published early: a credential across either edge of it is replaced whole", async (t) => {
  const MIB = 1024 * 1024;
  const FAR = 200 * 1024;
  for (const [name, before, after, expected, dropped] of [
    ['a credential across the kept prefix', `${'x'.repeat(MIB - 20)}${KNOWN.slice(0, 22)}`, `${KNOWN.slice(22)} after\n`,
      `${'x'.repeat(MIB - 20)}[REDACTED] after\n`, 2],
    // As published, the text ends with more than half of the credential, so D56 replaces it whatever the dropped bytes held.
    ['a published run the dropped bytes cut short', `${'x'.repeat(MIB - 25)}${KNOWN.slice(0, 30)}zz ordinary\n`, '',
      `${'x'.repeat(MIB - 25)}[REDACTED]`, 17],
    // Dropping the bytes between two pieces joins them in what is published, so the joined credential is replaced.
    ['pieces the dropped bytes join', `${'x'.repeat(MIB - 20)}${KNOWN.slice(0, 20)}zz\n`, `${KNOWN.slice(20)} after\n`,
      `${'x'.repeat(MIB - 20)}[REDACTED] after\n`, 3],
    ['a credential its configuration names, past the budget', `${'x'.repeat(MIB - 10)}${LEARNED} tail\n`, '',
      `${'x'.repeat(MIB - 10)}[REDACTED]`, LEARNED.length - 10 + ' tail\n'.length],
    ['a credential across the end of what was dropped', `${'x'.repeat(MIB)}${'y'.repeat(FAR)}${KNOWN.slice(0, 20)}`, `${KNOWN.slice(20)} after\n`,
      `${'x'.repeat(MIB)}[REDACTED] after\n`, FAR + 20],
    ['ordinary text beside what was dropped', `${'x'.repeat(MIB)}${'y'.repeat(FAR)}ordinary`, ' tail\n',
      `${'x'.repeat(MIB)} tail\n`, FAR + 'ordinary'.length],
  ] as const) {
    await t.test(name, async () => {
      const parts: string[] = [];
      const diagnostics: CodexProviderDiagnostic[] = [];
      const fixture = await createSeamsInstance({
        options: {
          env: { STARTUP_BEARER: LEARNED, CODEX_API_KEY: KNOWN }, stderr: (chunk) => { parts.push(Buffer.from(chunk).toString()); },
          onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
        },
        codex: () => {
          const respond = createCodexScriptResponder({});
          return createScriptedCodexProcess([], (message, codex) => {
            if ('method' in message && 'id' in message) {
              if (message.method === 'initialize') codex.writeStderr(before);
              if (message.method === 'config/read') {
                codex.push({ id: message.id, result: CONFIG } as CodexAppServerInboundMessage);
                return;
              }
              if (message.method === 'permissionProfile/list' && after) codex.writeStderr(after);
            }
            for (const reply of respond(message)) codex.push(reply);
          });
        },
      });
      try {
        await fixture.instance.configuration!.listConfiguration();
        assert.equal(parts.join(''), expected);
        assert.deepEqual(diagnostics.map(({ reasonCode, droppedBytes }) => [reasonCode, droppedBytes]),
          [['codex_app_server_held_stderr_truncated', dropped]]);
      } finally {
        await fixture.dispose();
      }
    });
  }
});

test('a session closed before its configuration read releases what it held at once, even when Codex outlives the kill', async (t) => {
  const stderr: string[] = [];
  const diagnostics: CodexProviderDiagnostic[] = [];
  const read = Promise.withResolvers<void>();
  const respond = createCodexScriptResponder({});
  const codex = createScriptedCodexProcess([], (message, process) => {
    if (!('method' in message && 'id' in message)) return;
    if (message.method === 'initialize') process.writeStderr(`startup ${KNOWN} done\n`);
    if (message.method === 'config/read') return;
    for (const reply of respond(message)) process.push(reply);
    if (message.method === 'configRequirements/read') setImmediate(read.resolve);
  });
  const release = codex.ignoreShutdown();
  const fixture = await createSeamsInstance({
    options: {
      env: { CODEX_API_KEY: KNOWN },
      stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
      onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
      limits: { terminationGracePeriodMs: 5, terminationKillWaitMs: 5 },
    },
    codex: (purpose) => purpose === 'session' ? codex : undefined,
  });
  t.after(async () => {
    release();
    await fixture.dispose();
  });
  const controller = new AbortController();
  const opening = Promise.resolve(fixture.instance.adapter.createSession({ ...codexSessionInput(fixture), signal: controller.signal }));
  await read.promise;
  controller.abort();
  await assert.rejects(opening, { name: 'AbortError' });
  // The caller's abort ends its wait at once; the owned close reports afterwards, while Codex still ignores shutdown.
  const reasons = () => diagnostics.map(({ reasonCode }) => reasonCode);
  await waitUntil(() => reasons().includes('codex_app_server_shutdown_timeout'), () => `the shutdown diagnostic, after ${JSON.stringify(reasons())}`);
  release();
  await fixture.dispose();
  // The close released what waited with the credentials known, and said the read never settled, each exactly once.
  assert.deepEqual(reasons(), ['codex_app_server_configuration_unread_at_exit', 'codex_app_server_shutdown_timeout', 'codex_call_unanswered_at_exit']);
  assert.equal(stderr.join(''), 'startup [REDACTED] done\n');
});
