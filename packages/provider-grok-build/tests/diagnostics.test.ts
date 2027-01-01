// ------------------------------------------------------------------------------------------------
//                diagnostics.test.ts - Real-process Grok stderr and lifecycle diagnostics
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic, ProviderStderrOption } from '@agen-ai/provider-kit';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { GROK_BUILD_RECORDED_INITIALIZE } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildProcessReporter } from '../src/node/diagnostics.js';
import { grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

const API_KEY = 'grok-diagnostic-fixture-key';
const TOKEN = 'grok-diagnostic-fixture-token';
const ACCOUNT = 'grok-diagnostic-fixture-account';
const lines = ['auth: using {secret}', `grok: lost the model stream for ${ACCOUNT}`];
const authProviderCommand = `printf '%s\\n' '${JSON.stringify({ access_token: TOKEN, expires_in: 60, issuer: 'fixture' })}'`;

interface Failure {
  readonly kind: 'exit' | 'close_stdout' | 'malformed_frame' | 'stall';
  readonly phase: 'idle' | 'prompt' | 'startup' | 'discovery' | 'never';
  readonly external: boolean;
  readonly failOn?: 'initialize' | 'session/new';
  readonly large?: number;
  readonly stderr?: ProviderStderrOption;
}

const SCRIPTED_GROK = String.raw`
const { execFileSync } = require('node:child_process');
const { closeSync, existsSync, writeSync } = require('node:fs');
if (process.argv.includes('--version')) {
  writeSync(1, 'grok 1.0.88 (2fe3608f7398) [stable]\n');
  process.exit(0);
}
if (process.argv.includes('--help')) process.exit(0);
const send = (message) => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const grokCom = { id: 'grok.com', name: 'Grok', description: 'Sign in with Grok' };
const initialize = () => process.env.XAI_API_KEY === undefined
  ? { ...recorded.initialize, authMethods: [{ ...grokCom, _meta: { external_provider: true } }],
      _meta: { ...recorded.initialize._meta, defaultAuthMethodId: null } }
  : { ...recorded.initialize, authMethods: [{ id: 'xai.api_key', name: 'xAI API key', description: 'Use XAI_API_KEY' }, grokCom],
      _meta: { ...recorded.initialize._meta, defaultAuthMethodId: 'xai.api_key' } };
let token = '';
const runAuthProvider = () => {
  try {
    const printed = execFileSync('/bin/sh', ['-c', process.env.GROK_AUTH_PROVIDER_COMMAND], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    token = JSON.parse(printed).access_token;
    return true;
  } catch {
    return false;
  }
};
const fail = () => {
  clearInterval(poll);
  const diagnostic = failure.stderr.map((line) => line.replace('{secret}', process.env.XAI_API_KEY ?? token)).join('\n') + '\n';
  process.stderr.write('x'.repeat(failure.large ?? 0) + diagnostic, () => {
    if (failure.kind === 'stall') return;
    if (failure.kind === 'exit') process.exit(failure.exitCode);
    if (failure.kind === 'close_stdout') closeSync(1);
    else writeSync(1, '{"jsonrpc": "2.0", "method":\n');
  });
};
const poll = setInterval(() => { if (existsSync('.fail')) fail(); }, 10);
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (message.method === undefined || message.id === undefined) continue;
    if (message.method === failure.failOn) fail();
    else if (message.method === 'initialize') send({ id: message.id, result: initialize() });
    else if (message.method === 'authenticate') {
      if (process.env.GROK_AUTH_PROVIDER_COMMAND === undefined || runAuthProvider()) send({ id: message.id, result: {} });
      else send({ id: message.id, error: { code: -32000, message: 'Authentication failed' } });
    }
    else if (message.method === 'session/new') send({ id: message.id, result: recorded.sessionNew });
    else if (message.method === 'session/prompt') fail();
    else send({ id: message.id, result: message.method.startsWith('_x.ai/') ? { result: { skills: [], plugins: [], servers: [] } } : {} });
  }
});
process.stdin.on('end', () => process.exit(failure.exitCode));
`;

async function runScenario(input: Failure) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenai-grok-diagnostic-')));
  const cwd = join(root, 'working');
  const homePath = join(root, 'grok-home');
  const logFile = join(root, 'additional.log');
  const reports: ProviderDiagnostic[] = [];
  const reported = Promise.withResolvers<void>();
  try {
    await mkdir(cwd);
    const binaryPath = join(root, 'grok');
    await writeFile(binaryPath, [
      `#!${process.execPath}`,
      `const recorded = ${JSON.stringify(GROK_BUILD_RECORDED_INITIALIZE())};`,
      `const failure = ${JSON.stringify({ kind: input.kind, failOn: input.failOn, exitCode: 3, stderr: lines, large: input.large })};`,
      SCRIPTED_GROK,
    ].join('\n'), { mode: 0o700 });
    const driver = createGrokBuildProviderDriver({
      binaryPath, homePath, catalogWorkingDirectory: cwd,
      env: { PATH: '/usr/bin:/bin', HOME: root, GROK_LOG_FILE: logFile },
      credentials: input.external ? { authProviderCommand } : { apiKey: API_KEY },
      ...(input.kind === 'stall' ? { limits: { processStartTimeoutMs: 750 } } : {}),
      onDiagnostic(value) { reports.push(value); reported.resolve(); },
      ...(input.stderr === undefined ? {} : { stderr: input.stderr }),
    });
    const id = parseAgentInstanceId('grok:diagnostics');
    const registry = await createAgentProviderRegistry({
      drivers: [driver], definitions: [{ providerKey: driver.providerKey, instanceId: id, driverConfiguration: {} }],
    });
    try {
      const instance = registry.requireInstance(id);
      if (input.phase === 'discovery') {
        assert.ok(instance.configuration);
        await assert.rejects(async () => instance.configuration!.listConfiguration());
        return { reports, logs: [join(homePath, 'logs'), logFile] };
      }
      const created = Promise.resolve(instance.adapter.createSession({
        ...grokBuildSessionContext(undefined, cwd), onBindingCreated() {},
      }));
      if (input.phase === 'startup') {
        if (input.kind === 'stall') await assert.rejects(created);
        else await assert.rejects(created, { reasonCode: /^grok_build_(process_failed|acp_transport_failed|acp_protocol_failed)$/u });
      } else {
        const session = await created;
        try {
          if (input.phase === 'idle') await writeFile(join(cwd, '.fail'), '');
          if (input.phase === 'prompt') {
            const execution = session.startTurn(grokBuildTurnCommand());
            await assert.rejects(Array.fromAsync(execution.outputs), { name: 'ProviderTurnUncertaintyError' });
          }
          if (input.phase !== 'never') {
            const timeout = new AbortController();
            try {
              await Promise.race([reported.promise, delay(4_000, undefined, { signal: timeout.signal })
                .then(() => assert.fail('Grok failure produced no diagnostic.'))]);
            } finally { timeout.abort(); }
          }
        } finally { await session.close({ reason: 'other' }); }
      }
    } finally { await registry.dispose(); }
    return { reports, logs: [join(homePath, 'logs'), logFile] };
  } finally { await rm(root, { recursive: true, force: true }); }
}

const EXITED = /^grok_build_(process_failed|acp_transport_failed)$/u;
const TRANSPORT = /^grok_build_acp_transport_failed$/u;
const PROTOCOL = /^grok_build_acp_protocol_failed$/u;

test('a failed native spawn reports once and never hands a process to launch observers', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-spawn-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const events: ProviderDiagnostic[] = [];
  const reporter = createGrokBuildProcessReporter({ onDiagnostic: event => events.push(event) });
  assert.throws(() => reporter.start({
    command: join(cwd, 'missing'), args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'], cwd, env: {},
  }), { reasonCode: 'grok_build_process_spawn_failed' });
  await reporter.terminate();
  assert.deepEqual(events.map(event => event.reasonCode), ['grok_build_process_spawn_failed']);
});

test('a Grok crash during configuration discovery reports one content-free diagnostic', async () => {
  const { reports, logs } = await runScenario({ phase: 'discovery', kind: 'exit', external: false, failOn: 'initialize' });
  assert.equal(reports.length, 1);
  assert.match(reports[0]!.reasonCode, EXITED);
  assert.deepEqual([reports[0]!.exitCode, reports[0]!.signal, reports[0]!.stderrBytes, reports[0]!.harnessLogs],
    [3, null, Buffer.byteLength(lines.join('\n').replace('{secret}', API_KEY) + '\n'), logs]);
  assert.equal(JSON.stringify(reports).includes(ACCOUNT), false);
  assert.equal(JSON.stringify(reports).includes(API_KEY), false);
});

test('Grok startup timeout reports one diagnostic for the owned native process', async () => {
  const { reports, logs } = await runScenario({ phase: 'startup', kind: 'stall', external: false, failOn: 'initialize' });
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.reasonCode, 'grok_build_process_start_timeout');
  assert.deepEqual(reports[0]!.harnessLogs, logs);
  assert.equal(reports[0]!.stderrBytes, Buffer.byteLength(lines.join('\n').replace('{secret}', API_KEY) + '\n'));
  assert.equal(JSON.stringify(reports).includes(API_KEY), false);
});

for (const row of [
  { phase: 'idle', kind: 'exit', external: false, reason: EXITED },
  { phase: 'idle', kind: 'close_stdout', external: true, reason: TRANSPORT },
  { phase: 'idle', kind: 'malformed_frame', external: false, reason: PROTOCOL },
  { phase: 'prompt', kind: 'exit', external: true, reason: EXITED },
  { phase: 'prompt', kind: 'close_stdout', external: false, reason: TRANSPORT },
  { phase: 'prompt', kind: 'malformed_frame', external: true, reason: PROTOCOL },
  { phase: 'startup', failOn: 'initialize', kind: 'exit', external: false, reason: EXITED },
  { phase: 'startup', failOn: 'session/new', kind: 'exit', external: true, reason: EXITED },
  { phase: 'startup', failOn: 'session/new', kind: 'malformed_frame', external: false, reason: PROTOCOL },
] as const) {
  const when = 'failOn' in row ? `during ${row.failOn}` : row.phase === 'idle' ? 'on an idle session' : 'during a prompt';
  test(`Grok ${row.kind} ${when} reports one content-free diagnostic with exit, stderr size and logs`, async () => {
    const { reports, logs } = await runScenario(row);
    assert.equal(reports.length, 1);
    const report = reports[0]!;
    const secret = row.external ? TOKEN : API_KEY;
    const bytes = Buffer.byteLength(lines.map((line) => line.replace('{secret}', secret)).join('\n') + '\n');
    assert.match(report.reasonCode, row.reason);
    assert.deepEqual(report, { reasonCode: report.reasonCode, exitCode: 3, signal: null, stderrBytes: bytes, harnessLogs: logs });
  });
}

test('a nonzero Grok exit during provider-initiated close emits no failure diagnostic', async () => {
  const { reports } = await runScenario({ phase: 'never', kind: 'exit', external: true });
  assert.deepEqual(reports, []);
});

test('Grok drains 1 MiB of stderr plus trailing output and exposes it only to an opted-in callback', async () => {
  const chunks: Buffer[] = [];
  const large = 1024 * 1024;
  const { reports } = await runScenario({ phase: 'prompt', kind: 'exit', external: true, large,
    stderr: (chunk) => { chunks.push(Buffer.from(chunk)); },
  });
  const expected = 'x'.repeat(large) + lines.map((line) => line.replace('{secret}', TOKEN)).join('\n') + '\n';
  const actual = Buffer.concat(chunks);
  assert.equal(actual.length, Buffer.byteLength(expected));
  assert.ok(actual.equals(Buffer.from(expected)), 'Grok stderr bytes differ from its native output');
  assert.equal(reports[0]?.stderrBytes, actual.length);
});
