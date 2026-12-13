// ------------------------------------------------------------------------------------------------
//                learningWindow.test.ts - Output waits while a server's configuration is read, at start and on reload (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { OPENCODE_STDERR_HELD_BYTES } from '../src/node/nativeProcess.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const TOKEN = 'docs-token-value-0123';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_window0001', ordinal: 0 };
const echo = `The docs server answered with ${TOKEN}.`;
const replying = (before: readonly unknown[] = [], text = echo) => openCodeSyntheticTurn([...before as OpenCodeRecordedEvent[],
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
  { event: { type: 'session.text.ended', data: { ...message, text } } },
], 'msg_window0001');
/** Reads OpenCode never answers: the provider's request timeout ends each attempt. */
const unanswered = Array.from({ length: 8 }, () => ({ delayMs: 600_000 }));
const REQUEST_TIMEOUT_MS = 2_000;

/** The token is the project file's: OpenCode substitutes `{env:DOCS_TOKEN}` into its MCP header, so only its reads name it. */
function project() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-window-')));
  mkdirSync(join(directory, 'home'));
  const path = join(directory, 'opencode.jsonc');
  writeFileSync(path, '{\n  "mcp": { "docs": { "type": "remote", "url": "https://mcp.example.com/docs",\n'
    + '    "headers": { "x-docs-token": "{env:DOCS_TOKEN}" } } },\n}\n');
  const reported = [{ type: 'document', path, info: { mcp: { servers: { docs: { type: 'remote', url: 'https://mcp.example.com/docs',
    headers: { 'x-docs-token': TOKEN } } } } } }];
  const home = join(directory, 'home');
  const env = (extra: Readonly<Record<string, string>> = {}) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'), DOCS_TOKEN: TOKEN, ...extra });
  return { directory, path, reported, env, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

async function observed(scenario: Readonly<Record<string, unknown>>, env: Readonly<Record<string, string>>,
  run: (harness: Awaited<ReturnType<typeof createOpenCodeHarness>>) => Promise<void>, limits?: Readonly<{ requestTimeoutMs: number }>,
  written: string[] = [], fetch?: typeof globalThis.fetch) {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness(scenario as never, {
    options: { stderr: (chunk: Uint8Array) => { written.push(Buffer.from(chunk).toString('utf8')); }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      ...(limits ? { limits: { serverStartTimeoutMs: 10_000, ...limits } } : {}), ...(fetch ? { fetch } : {}) },
    driverConfiguration: { credentials: 'harness-login', env },
  });
  try {
    await run(harness);
  } finally {
    await harness.dispose();
  }
  return { stderr: () => written.join(''), diagnostics };
}

test('the earliest stderr, written as OpenCode starts and while its configuration is read, waits for the read and has the '
  + 'project file\'s token replaced', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    let items: readonly string[] = [];
    const seen = await observed({ events: [replying()], config: sources.reported, stderr: `mcp docs: connect failed with x-docs-token ${TOKEN}\n`,
      configReads: [{ stderr: `reading opencode.jsonc: x-docs-token ${TOKEN}\n`, delayMs: 400 }] }, sources.env(), async (harness) => {
      items = streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'))).outputs);
    });
    await until(() => seen.stderr().includes('reading opencode.jsonc'), 'the stderr OpenCode wrote is forwarded');
    assert.equal(seen.stderr(), 'mcp docs: connect failed with x-docs-token [REDACTED]\nreading opencode.jsonc: x-docs-token [REDACTED]\n');
    assert.deepEqual(items, ['The docs server answered with [REDACTED].']);
  } finally {
    sources.dispose();
  }
});

test('a start slower than the request timeout does not use up the wait: it runs from when the first reads are sent, so the '
  + 'startup stderr and what the read writes have the token replaced', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    const seen = await observed({ events: [replying([], 'Done.')], config: sources.reported, listenDelayMs: 2_500,
      stderr: `mcp docs: connect failed with x-docs-token ${TOKEN}\n`,
      configReads: [{ stderr: `reading opencode.jsonc: x-docs-token ${TOKEN}\n`, delayMs: 300 }] }, sources.env(), async (harness) => {
      await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'));
    }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    await until(() => seen.stderr().includes('reading opencode.jsonc'), 'the stderr OpenCode wrote is forwarded');
    assert.equal(seen.stderr(), 'mcp docs: connect failed with x-docs-token [REDACTED]\nreading opencode.jsonc: x-docs-token [REDACTED]\n');
    assert.deepEqual(seen.diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late'), []);
  } finally {
    sources.dispose();
  }
});

test('a server that exits right after its configuration read, while its start still waits: its stderr is released at exit and its '
  + 'start-failure diagnostic, whose log directory holds the token, are replaced', { timeout: 30_000 }, async () => {
  const sources = project();
  let pid: number | undefined;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const response = await globalThis.fetch(url, init);
    if (new URL(String(url)).pathname === '/api/info') pid = ((await response.clone().json()) as { pid: number }).pid;
    return response;
  };
  const gone = () => {
    try {
      process.kill(pid!, 0);
      return false;
    } catch {
      return pid !== undefined;
    }
  };
  // The project file is read once OpenCode has exited: its token is learned only after the start failed. A wait released
  // at the exit would let that stderr out first, so the read waits for it too, for a while.
  const written: string[] = [];
  const open = fs.promises.open;
  fs.promises.open = async function gated(this: unknown, ...args: Parameters<typeof open>) {
    if (String(args[0]) === sources.path) {
      await until(gone, 'OpenCode exited');
      await until(() => written.join('').includes('invalid MCP header'), 'the stderr released at the exit', 500).catch(() => undefined);
    }
    return open.apply(this, args);
  } as typeof open;
  syncBuiltinESMExports();
  try {
    const data = join(sources.directory, `data-${TOKEN}`);
    const seen = await observed({ events: [replying()], config: sources.reported, eventsHeld: true,
      configReads: [{ stderr: `invalid MCP header x-docs-token ${TOKEN}\n`, exit: true }] }, sources.env({ XDG_DATA_HOME: data }),
    async (harness) => { await assert.rejects(harness.createSession()); }, undefined, written, fetch);
    await until(() => seen.diagnostics.some(({ harnessLogs }) => harnessLogs !== undefined), 'the start failure is reported');
    assert.equal(seen.stderr(), 'invalid MCP header x-docs-token [REDACTED]\n');
    assert.deepEqual(seen.diagnostics.flatMap(({ harnessLogs }) => harnessLogs ?? []),
      [join(sources.directory, 'data-[REDACTED]', 'opencode', 'log')]);
    assert.ok(!JSON.stringify(seen.diagnostics).includes(TOKEN), JSON.stringify(seen.diagnostics));
  } finally {
    fs.promises.open = open;
    syncBuiltinESMExports();
    sources.dispose();
  }
});

test('between config.updated and its fresh read, stderr and an unknown event\'s diagnostic wait for the read and have the token '
  + 'the reload added replaced', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    const reload = [{ event: { type: 'config.updated', data: {} } }, { event: { type: `docs.${TOKEN}`, data: {} } }];
    let items: readonly string[] = [];
    const seen = await observed({ events: [replying(reload)], config: [], reloadedConfig: sources.reported,
      reloadedConfigReads: [{ stderr: `reloaded opencode.jsonc: x-docs-token ${TOKEN}\n`, delayMs: 400 }] }, sources.env(), async (harness) => {
      items = streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'))).outputs);
    });
    await until(() => seen.stderr().includes('x-docs-token'), 'the stderr OpenCode wrote is forwarded');
    assert.equal(seen.stderr(), 'reloaded opencode.jsonc: x-docs-token [REDACTED]\n');
    assert.deepEqual(seen.diagnostics.flatMap(({ eventType }) => eventType ?? []), ['docs.[REDACTED]']);
    assert.deepEqual(items, ['The docs server answered with [REDACTED].']);
  } finally {
    sources.dispose();
  }
});

test('a reload read OpenCode never answers delays only publication, by at most the request timeout: the text and the turn\'s '
  + 'completion are published then, with a content-free warning', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    let items: readonly string[] = [];
    let elapsed = 0;
    const seen = await observed({ events: [replying([{ event: { type: 'config.updated', data: {} } }], 'Done.')], config: [],
      reloadedConfig: sources.reported, reloadedConfigReads: unanswered }, sources.env(), async (harness) => {
      const session = await harness.createSession();
      const started = performance.now();
      items = streamedItems((await collectOpenCodeTurn(session, openCodeTurn('Ask the docs server'))).outputs);
      elapsed = performance.now() - started;
    }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    assert.deepEqual(items, ['Done.']);
    // A wait for the read itself would take its three attempts: more than three request timeouts.
    assert.ok(elapsed < 2.25 * REQUEST_TIMEOUT_MS, `the turn took ${Math.round(elapsed)} ms`);
    // The reload read's, and the settings read after the turn, whose configuration OpenCode never answers either.
    const late = seen.diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late');
    assert.ok(late.length >= 1 && late.length <= 2, `${late.length} warnings`);
  } finally {
    sources.dispose();
  }
});

test('a server whose configuration read OpenCode never answers subscribes, opens its session and runs the turn meanwhile; output is '
  + 'released at the request timeout with a content-free warning', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    let items: readonly string[] = [];
    let elapsed = 0;
    const seen = await observed({ events: [replying([], 'Done.')], config: sources.reported, configReads: unanswered }, sources.env(), async (harness) => {
      const started = performance.now();
      items = streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'))).outputs);
      elapsed = performance.now() - started;
    }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    assert.deepEqual(items, ['Done.']);
    // Opening the session and starting the turn each read the settings, giving up at one request timeout; connect's reads,
    // waited for, would add three more.
    assert.ok(elapsed < 3.25 * REQUEST_TIMEOUT_MS, `opening and the turn took ${Math.round(elapsed)} ms`);
    assert.ok(seen.diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_credential_read_late'), JSON.stringify(seen.diagnostics));
  } finally {
    sources.dispose();
  }
});

test('stderr past the held bound while the configuration is read is never forwarded, only counted, and what follows is '
  + 'forwarded whole after it', { timeout: 30_000 }, async () => {
  const sources = project();
  try {
    const flood = 'a'.repeat(OPENCODE_STDERR_HELD_BYTES + 512 * 1_024);
    // The turn runs during the read; OpenCode writes this once the read answered.
    const seen = await observed({ events: [replying([{ pauseMs: 1_000 }, { stderrText: `after the read x-docs-token ${TOKEN}\n` }])], config: sources.reported,
      stderr: flood, configReads: [{ delayMs: 600 }] }, sources.env(), async (harness) => {
      await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'));
    });
    await until(() => seen.stderr().includes('x-docs-token'), 'the stderr after the read is forwarded');
    const [held, after] = seen.stderr().split(/(?=after the read)/u);
    assert.match(held!, /^a+$/u);
    assert.ok(held!.length <= OPENCODE_STDERR_HELD_BYTES, `${held!.length} bytes waited`);
    assert.equal(after, 'after the read x-docs-token [REDACTED]\n');
    const withheld = seen.diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_stderr_withheld');
    assert.deepEqual(withheld.map(({ stderrBytes }) => stderrBytes), [flood.length - held!.length]);
  } finally {
    sources.dispose();
  }
});
