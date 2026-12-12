// ------------------------------------------------------------------------------------------------
//                release15.test.ts - Cursor SDK 1.5: key variables, the inline OAuth store, shell deltas, waits
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { installedCursorVersion } from '../src/node/native.js';
import type { CursorSdkModule } from '../src/node/options.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { installedCursorRelease } from './support/releaseRecords.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { authDataDir, authStore, publishPastStore } from './support/mcpAuthStore.js';
import { payload } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';

const keyNames = ['GROK_BUILD_API_KEY', 'grok_build_api_key', 'CURSOR_API_KEY', 'cursor_api_key'];
function environment(t: TestContext, values: Readonly<Record<string, string>>) {
  const prior = Object.fromEntries(keyNames.map((name) => [name, process.env[name]]));
  for (const name of keyNames) delete process.env[name];
  Object.assign(process.env, values);
  t.after(() => { for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
}

async function keyRun(version: string | undefined, printed: readonly string[]) {
  const text = printed.map((value) => `key ${value}\n`).join('');
  const sdk = createScriptedCursorSdk({ ...compatibility, version: version as string, rows: [{ source: 'delta', payload: { type: 'text-delta', text } }] });
  // The harness's own route: the environment key Cursor resolves, else its stored login.
  const { registry, instance } = await open({ settingSources: [], credentials: 'harness-login', sdk: async () => sdk });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    const session = await instance.adapter.createSession(sessionInput);
    const assistant = events(await collect(session.startTurn(turn).outputs)).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
    const diagnostics = ready.diagnostics?.data as Readonly<Record<string, unknown>> | undefined;
    return { assistant, source: [diagnostics?.authSource, diagnostics?.authVariable], undetermined: diagnostics?.authVariableUndetermined,
      sourceUndetermined: diagnostics?.authSourceUndetermined };
  } finally { await registry.dispose(); }
}

test('without a release version every key variable stays protected, and readiness names one only where every rule agrees', async (t) => {
  const keys = { GROK_BUILD_API_KEY: 'tv-0000-grok-build-key', CURSOR_API_KEY: 'tv-0000-exact-cursor-key' };
  environment(t, keys);
  for (const version of [undefined, 'development-build']) {
    const unknown = await keyRun(version, Object.values(keys));
    assert.equal(unknown.assistant, 'key [REDACTED]\n'.repeat(2), String(version));
    assert.deepEqual([...unknown.source, unknown.undetermined], ['environment', undefined, true], String(version));
  }
  environment(t, { CURSOR_API_KEY: keys.CURSOR_API_KEY });
  const agreed = await keyRun(undefined, [keys.CURSOR_API_KEY]);
  assert.deepEqual([agreed.assistant, ...agreed.source, agreed.undetermined], ['key [REDACTED]\n', 'environment', 'CURSOR_API_KEY', undefined]);
});

test('without a release version, readiness names the key source only where every rule agrees', async (t) => {
  // 1.4.2 sends an empty CURSOR_API_KEY and reads no other spelling; from 1.5.1 Cursor skips a
  // blank value and reads any spelling.
  for (const keys of [{ CURSOR_API_KEY: '' }, { cursor_api_key: 'tv-0000-only-lower-key' }] as Readonly<Record<string, string>>[]) {
    environment(t, keys);
    for (const version of [undefined, 'development-build']) {
      const unknown = await keyRun(version, []);
      assert.deepEqual([unknown.source[0], unknown.sourceUndetermined, unknown.undetermined], [undefined, true, true], `${JSON.stringify(keys)} ${version}`);
    }
  }
  environment(t, {});
  const neither = await keyRun(undefined, []);
  assert.deepEqual([...neither.source, neither.sourceUndetermined, neither.undetermined], ['stored_login', undefined, undefined, undefined]);
});

test('an injected module that is the installed SDK takes its release from that package\'s manifest', async () => {
  const installed = await import('@cursor/sdk') as unknown as CursorSdkModule;
  assert.equal(await installedCursorVersion(installed, true), installedCursorRelease());
  assert.equal(await installedCursorVersion({ ...installed }, true), undefined);
});

test('from 1.5.1 every key variable Cursor can resolve is protected, and readiness names the one it uses', async (t) => {
  const keys = { GROK_BUILD_API_KEY: 'tv-0000-grok-build-key', cursor_api_key: 'tv-0000-lower-case-key', CURSOR_API_KEY: 'tv-0000-exact-cursor-key' };
  environment(t, keys);
  const modern = await keyRun('1.5.2', Object.values(keys));
  assert.equal(modern.assistant, 'key [REDACTED]\n'.repeat(3));
  assert.deepEqual(modern.source, ['environment', 'GROK_BUILD_API_KEY']);
  // 1.4.2 reads CURSOR_API_KEY exactly, so only that value is its key.
  const earlier = await keyRun('1.4.2', Object.values(keys));
  assert.equal(earlier.assistant, `key ${keys.GROK_BUILD_API_KEY}\nkey ${keys.cursor_api_key}\nkey [REDACTED]\n`);
  assert.deepEqual(earlier.source, ['environment', 'CURSOR_API_KEY']);
});

test('Cursor tries each name exactly and then in any case before the next, skipping blank values', async (t) => {
  environment(t, { GROK_BUILD_API_KEY: '  ', grok_build_api_key: 'tv-0000-lower-grok-key', CURSOR_API_KEY: 'tv-0000-exact-cursor-key' });
  assert.deepEqual((await keyRun('1.5.2', [])).source, ['environment', 'grok_build_api_key']);
  environment(t, { cursor_api_key: 'tv-0000-only-lower-key' });
  const lower = await keyRun('1.5.2', ['tv-0000-only-lower-key']);
  assert.deepEqual([lower.assistant, ...lower.source], ['key [REDACTED]\n', 'environment', 'cursor_api_key']);
  assert.deepEqual((await keyRun('1.4.2', [])).source, ['stored_login', undefined]);
});

test('the inline servers\' MCP OAuth store is protected, and partial when it cannot be read', async (t) => {
  const token = 'test-value-0000-inline-access';
  await authStore(t, authDataDir(), 'inline-readable', JSON.stringify({ inline: { tokens: { access_token: token } } }), 'mcp-inline-auth.json');
  const readable = await publishPastStore(token);
  assert.deepEqual([readable.text, readable.warnings], [payload('[REDACTED]'), []]);
  const broken = join(authDataDir(), 'projects', 'inline-broken');
  await mkdir(join(broken, 'mcp-inline-auth.json'), { recursive: true });
  t.after(() => rm(broken, { recursive: true, force: true }));
  const partial = await publishPastStore(token);
  assert.deepEqual([partial.text, partial.warnings], [payload('[REDACTED]'), ['cursor_credential_discovery_timeout']]);
});

const callId = 'shell-tool-call';
const args = { command: 'printf fixture' };
const delta = (payload: Record<string, unknown>): CursorSdkFixtureRow => ({ source: 'delta', payload } as CursorSdkFixtureRow);
const started = delta({ type: 'tool-call-started', callId, modelCallId: 'model', toolCall: { type: 'shell', args } });
const chunk = (stream: 'stdout' | 'stderr', content: string) => delta({ type: 'shell-tool-call-delta', callId, modelCallId: 'model', stream, content });
const completed = (stdout: string, stderr: string) => delta({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'shell', args, result: { status: 'success', value: { exitCode: 0, stdout, stderr, executionTime: 1, signal: '' } } } });

async function commandOutput(rows: CursorSdkFixtureRow[]) {
  const diagnostics: string[] = [];
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.5.2', rows });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk, onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    return { chunks: output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : []), diagnostics };
  } finally { await registry.dispose(); }
}

test('a shell call\'s stdout and stderr chunks stream through the guard in order, and the final result repeats none', async () => {
  const cut = await commandOutput([started, chunk('stdout', 'first '), chunk('stderr', 'warning '), chunk('stdout', 'second\n')]);
  assert.deepEqual(cut.chunks, ['first ', 'warning ', 'second\n']);
  const finished = await commandOutput([started, chunk('stdout', 'first '), chunk('stderr', 'warning '), chunk('stdout', 'second\n'),
    completed('first second\n', 'warning ')]);
  assert.equal(finished.chunks.join(''), 'first warning second\n');
  const split = fakeKey.length / 2;
  const secret = await commandOutput([started, chunk('stdout', 'key ' + fakeKey.slice(0, split)), chunk('stdout', fakeKey.slice(split) + '\n'),
    completed('key ' + fakeKey + '\n', '')]);
  assert.equal(secret.chunks.join(''), 'key [REDACTED]\n');
  // When both kinds stream one command, 1.5.0 publishes its chunks by call ID and reports the
  // callback's text unchosen, never published.
  const both = await commandOutput([started, chunk('stdout', 'same\n'),
    delta({ type: 'shell-output-delta', event: { case: 'stdout', value: { data: 'same\n' } } }), completed('same\n', '')]);
  assert.deepEqual([both.chunks.join(''), both.diagnostics], ['same\n', ['cursor_shell_callback_unchosen']]);
});

async function rateLimited(retryAfterMs: unknown) {
  const sdk = createScriptedCursorSdk({ ...compatibility, version: '1.5.2', rows: [] });
  const limited = Object.assign(new Error('Rate limited.'), { name: 'RateLimitError', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  const failing = { ...sdk, Cursor: { ...sdk.Cursor, models: { ...sdk.Cursor.models, async list() { throw limited; } } } };
  const { registry } = await open({ settingSources: [], sdk: async () => failing });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    assert.equal(ready.status, 'unavailable');
    assert.equal(ready.reason?.code, 'cursor_sdk_rate_limited', String(retryAfterMs));
    return ready.reason?.recovery;
  } finally { await registry.dispose(); }
}

test('a rate-limit error\'s wait becomes the retry time', async () => {
  for (const retryAfterMs of [0, 2_000, 2_147_483_647]) {
    const before = Date.now();
    const recovery = await rateLimited(retryAfterMs);
    assert(recovery?.kind === 'retry' && recovery.notBefore !== undefined);
    const at = Date.parse(recovery.notBefore);
    assert(at >= before + retryAfterMs && at <= Date.now() + retryAfterMs, recovery.notBefore);
  }
});

test('a fractional wait rounds up to whole milliseconds, so it is never an immediate retry', async (t) => {
  const now = Date.parse('2026-11-27T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const recovery = await rateLimited(0.5);
  assert.deepEqual(recovery, { kind: 'retry', notBefore: new Date(now + 1).toISOString() });
});

test('a wait past the SDK\'s timer cap, or no number at all, keeps the rate-limit error without a retry time', async () => {
  for (const retryAfterMs of [undefined, 2_147_483_648, 1e15, Number.MAX_VALUE, Infinity, -1, NaN, '2000', null]) {
    assert.deepEqual(await rateLimited(retryAfterMs), { kind: 'unknown' }, String(retryAfterMs));
  }
});
