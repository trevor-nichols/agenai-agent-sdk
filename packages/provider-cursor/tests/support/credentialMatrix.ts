// ------------------------------------------------------------------------------------------------
//                credentialMatrix.ts - Item 6 and D56 fixture: sources, public turns and the differential check
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { compareHarnessVersions } from '@agen-ai/provider-kit';
import type { CursorProviderDiagnostic, CursorProviderOptions, CursorSdkModule } from '../../src/node/index.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from '../support.js';
import { caseText, labelCaseText, logCell, nextCell } from './caseLog.js';
import { type Item6Claim as Claim, item6Probes as probes, type Item6Sample as Sample,
  referenceItem6Field as expected } from './item6Oracle.js';
import { local } from './installed.js';
import { compatibility } from './recordings.js';
import { installedCursorRelease } from './releaseRecords.js';

export type Server = NonNullable<CursorProviderOptions['mcpServers']>[string];
export const base = 'http://127.0.0.1:1/mcp';
export const sources = ['inline', 'project', 'user', 'plugin', 'marketplace'] as const;
export type Source = typeof sources[number];
export const rawRoutes = ['api-key', 'environment', 'prefixed-environment', 'login', 'sdk-store', 'oauth-store', 'inline-oauth-store',
  'inference-jwt', 'declared'] as const;
type RawRoute = typeof rawRoutes[number];
const version = installedCursorRelease();
// Keep the test expectation independent of the adapter. Cursor added GROK_BUILD_API_KEY in 1.5.1.
export const readsPrefixedKey = compareHarnessVersions(version, '1.5.1') !== -1;
export const header = (name: string, value: string): Server => ({ url: base, headers: { [name]: value } });
export const env = (name: string, value: string): Server => ({ command: 'fixture-only', env: { [name]: value } });

function setEnvironment(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

export async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cursor-item-6-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const data = join(home, 'cursor-data');
  const authPath = join(home, '.cursor/sdk/auth.json');
  const rawEnvironment = ['CURSOR_API_KEY', 'GROK_BUILD_API_KEY', 'INFERENCE_PROXY_JWT', 'ITEM6_FIXTURE_TOKEN'];
  const prior = Object.fromEntries(['HOME', 'CURSOR_DATA_DIR', ...rawEnvironment].map((name) => [name, process.env[name]]));
  for (const name of rawEnvironment) setEnvironment(name, undefined);
  process.env.HOME = home;
  process.env.CURSOR_DATA_DIR = data;
  await mkdir(workspace, { recursive: true });
  t.after(async () => {
    for (const [name, value] of Object.entries(prior)) setEnvironment(name, value);
    await rm(root, { recursive: true, force: true });
  });
  async function write(path: string, content: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  function configPath(source: Exclude<Source, 'inline'>, dir = workspace) {
    return {
      project: join(dir, '.cursor/mcp.json'), user: join(home, '.cursor/mcp.json'),
      plugin: join(home, '.cursor/plugins/local/probe/.mcp.json'),
      marketplace: join(home, '.cursor/plugins/cache/cursor-public/probe/1.0.0/.mcp.json'),
    }[source];
  }
  async function configure(source: Source, server: Server, spelling: (text: string) => string = (text) => text,
    dir = workspace): Promise<CursorProviderOptions> {
    if (source === 'inline') return { settingSources: [], mcpServers: { relay: server } };
    const path = configPath(source, dir);
    await write(path, spelling(JSON.stringify({ mcpServers: { relay: server } })));
    if (source === 'marketplace') await write(join(dirname(path), '.cache-complete'), '');
    return { settingSources: [source === 'project' || source === 'user' ? source : 'plugins'] };
  }
  async function raw(route: RawRoute, value: string, spelling: (text: string) => string = (text) => text): Promise<CursorProviderOptions> {
    switch (route) {
      case 'api-key': return { credentials: { apiKey: value } };
      case 'environment': process.env.CURSOR_API_KEY = value; return { credentials: 'harness-login' };
      case 'prefixed-environment': process.env.GROK_BUILD_API_KEY = value; return { credentials: 'harness-login' };
      case 'declared': return { extraSecretValues: [value] };
      case 'inference-jwt': process.env.INFERENCE_PROXY_JWT = value; return {};
      case 'login': return { credentials: 'harness-login' };
      case 'sdk-store':
        await write(authPath, spelling(JSON.stringify({ version: 1, backendUrl: 'https://api2.cursor.sh',
          createdAtMs: 1_800_000_000_000, apiKey: value })));
        return {};
      case 'oauth-store':
      case 'inline-oauth-store':
        await write(join(data, 'projects/fixture', route === 'oauth-store' ? 'mcp-auth.json' : 'mcp-inline-auth.json'),
          spelling(JSON.stringify({ relay: { tokens: { access_token: 'test-other-access-9812', refresh_token: value, token_type: 'Bearer' } } })));
        return {};
    }
  }
  const removeConfig = (source: Source) => source === 'inline' ? undefined : rm(configPath(source), { force: true });
  return { t, workspace, authPath, configure, raw, removeConfig };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

const discoveryTimeout = 'cursor_credential_discovery_timeout';

function assertDeadlineFree(output: ReturnType<typeof events>, diagnostics: readonly CursorProviderDiagnostic[]) {
  assert(!diagnostics.some(({ reasonCode }) => reasonCode === discoveryTimeout), 'credential discovery deadline in diagnostics');
  assert(!output.some((event) => event.type === 'runtime.warning' && event.payload.code === discoveryTimeout),
    'credential discovery deadline in a public event');
}

export async function installedText(t: TestContext, text: string,
  configure: (workspace: string) => Promise<CursorProviderOptions>) {
  const n = nextCell(t);
  const app = await local(t, async (send) => { await send({ type: 'text-delta', text }); });
  const diagnostics: CursorProviderDiagnostic[] = [];
  const { instance, registry } = await open({ settingSources: [], ...await configure(app.input.workingDirectory), sdk: app.sdk,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  try {
    const session = await instance.adapter.createSession(app.input);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(app.sent.length, 1);
    assertDeadlineFree(rows, diagnostics);
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
    const published = rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'assistant_text' ? [row.payload.delta] : []).join('');
    logCell(t, () => ({ n, kind: 'text', text: caseText(text), published: caseText(published) }));
    return published;
  } finally { await registry.dispose(); }
}

export const headerReading = '\u00a0inventory\u00a0';
export const paddedHeader = ' ' + headerReading + ' ';
export const headerSetCases = [
  { label: 'selected Cursor auth', headers: { 'x-cursor-auth': paddedHeader }, sent: true },
  { label: 'discarded Cursor auth alias', headers: { 'X-Cursor-Auth': 'test-selected-0000', 'x-cursor-auth': paddedHeader }, sent: false },
  { label: 'valid transport sibling', headers: { 'X-Fixture-Token': paddedHeader, 'X-Label': 'test-label' }, sent: true },
  { label: 'invalid transport sibling', headers: { 'X-Fixture-Token': paddedHeader, 'X-Label': 'π' }, sent: false },
] as const;

export const unicodeWritten = (value: string) => value.split('').map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
export const configuredAuth = (id: string, secret: string): Server => ({ url: base, auth: { CLIENT_ID: id, CLIENT_SECRET: secret } });
export const clientInfo = (id: string, secret: string) => ({ client_id: id, client_secret: secret, redirect_uris: [base] });

export function unlockedPem() {
  const passphrase = 'test-value-0000-passphrase';
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const exact = String(key.export({ type: 'pkcs8', format: 'pem' }));
  labelCaseText(exact, 'worker pem');
  const encrypted = String(key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }));
  return { exact, options: { extraSecretValues: [passphrase, encrypted] } };
}

export async function commands(probes: readonly string[], fx: Fixture, options: CursorProviderOptions,
  loginKey?: string, counted = false) {
  const n = counted ? undefined : nextCell(fx.t);
  const outcome = publishedCommands(probes, fx, options, loginKey);
  if (n !== undefined) {
    outcome.then((published) => logCell(fx.t, () => ({ n, kind: 'probes',
      probes: probes.map((probe, index) => [caseText(probe), caseText(published[index] ?? '')]) })),
    () => logCell(fx.t, () => ({ n, kind: 'probes', probes: probes.map((probe) => [caseText(probe), null]), outcome: 'rejected' })));
  }
  return outcome;
}

async function publishedCommands(probes: readonly string[], fx: Fixture, options: CursorProviderOptions,
  loginKey?: string) {
  const rows = probes.map((command, index): CursorSdkFixtureRow => ({
    source: 'delta',
    payload: { type: 'tool-call-completed', callId: 'matrix-' + index, modelCallId: 'model',
      toolCall: { type: 'shell', args: { command }, result: { status: 'error', error: { message: 'fixture result' } } } },
  }));
  const sdk = createScriptedCursorSdk({ ...compatibility, version, rows });
  let loggedIn = false;
  const port: CursorSdkModule = {
    ...sdk, getDefaultSdkAuthPath: () => fx.authPath,
    ...(loginKey === undefined ? {} : { Cursor: { ...sdk.Cursor, auth: {
      async status() {
        return loggedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 60_000 }
          : { status: 'logged-out' };
      },
      async login() { loggedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
      async logout() { loggedIn = false; },
    } } }),
  };
  const diagnostics: CursorProviderDiagnostic[] = [];
  const { registry, instance } = await open({ settingSources: [], ...options, sdk: async () => port,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  try {
    if (loginKey !== undefined) {
      const auth = instance.adapter.authentication;
      assert.equal(auth.kind, 'supported');
      await collect(auth.start({ attemptId: 'attempt:item-6', flow: 'browser' }));
      assert.equal(loggedIn, true);
    }
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: fx.workspace });
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    assert.equal(sdk.calls.send.length, 1);
    assertDeadlineFree(output, diagnostics);
    return output.flatMap((event) => {
      if (event.type !== 'item.completed' || event.payload.itemKind !== 'command_execution') return [];
      if (event.payload.details?.commandSummary !== undefined) return [event.payload.details.commandSummary];
      const prefix = 'fixture result\n';
      const summary = event.payload.summary;
      assert(typeof summary === 'string' && summary.startsWith(prefix));
      return [summary.slice(prefix.length)];
    });
  } finally { await registry.dispose(); }
}

// With a stride, a check runs only when it is the first of its label and claim class (planted or
// ordinary) in the test, or its ordinal is a multiple of the stride: a fixed representative subset.
export function checks(t: TestContext, fx: Fixture, { stride }: { stride?: number } = {}) {
  // The one-second production gate belongs to the held-read test. Mapping comparisons
  // still check every outcome for a deadline, with a budget well above ordinary load.
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay?: number, ...args: unknown[]) =>
    schedule(callback, delay === 1_000 ? 120_000 : delay, ...args));
  let scenarios = 0;
  let fields = 0;
  let mismatches = 0;
  const differences: unknown[] = [];
  const represented = new Set<string>();
  return {
    async check(label: string, sample: Sample, claims: readonly Claim[], options: CursorProviderOptions, written: readonly string[] = [], login?: string) {
      const n = nextCell(t);
      const planted = claims.length > 0;
      const pair = label + (planted ? ' planted' : ' ordinary');
      const selected = stride === undefined || !represented.has(pair) || n % stride === 0;
      represented.add(pair);
      if (!selected) return;
      const inputs = probes(sample, claims, written);
      logCell(t, () => ({ n, kind: 'check', label, sample, planted, probes: inputs.map((text) => [text, expected(text, claims)]) }));
      const actual = await commands(inputs, fx, options, login, true);
      assert.equal(actual.length, inputs.length);
      scenarios++;
      fields += inputs.length;
      for (const [index, text] of inputs.entries()) {
        const want = expected(text, claims);
        if (want === actual[index]) continue;
        mismatches++;
        if (differences.length < 10) differences.push({ label, sample, text, want, got: actual[index] });
      }
    },
    finish() {
      t.diagnostic(scenarios + ' scenarios, ' + fields + ' public fields, ' + mismatches + ' differences');
      assert.deepEqual(differences, []);
    },
  };
}
