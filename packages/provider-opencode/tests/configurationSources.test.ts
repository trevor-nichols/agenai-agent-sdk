// ------------------------------------------------------------------------------------------------
//                configurationSources.test.ts - Every configuration file OpenCode loads and expands teaches the credential set, again on reload (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const TOKEN = 'docs-token-value-0123';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_sources0001', ordinal: 0 };
const echo = `The docs server answered with ${TOKEN}.`;
const replying = (before: readonly OpenCodeRecordedEvent[] = []): readonly OpenCodeRecordedEvent[] => openCodeSyntheticTurn([...before,
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: echo } } },
  { event: { type: 'session.text.ended', data: { ...message, text: echo } } },
], 'msg_sources0001');

/** A project's own `opencode.jsonc` as the member wrote it, comments included, and what OpenCode reports after expanding it. */
function projectFile() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-project-')));
  mkdirSync(join(project, '.opencode'));
  const path = join(project, 'opencode.jsonc');
  const written = `{\n  // the docs server, its token from the member's environment\n  "mcp": { "docs": { "type": "remote", "url": "https://mcp.example.com/docs",\n    "headers": { "x-docs-token": "{env:DOCS_TOKEN}" } } },\n}\n`;
  writeFileSync(path, written);
  const reported = [{ type: 'document', path, info: { mcp: { servers: { docs: { type: 'remote', url: 'https://mcp.example.com/docs',
    headers: { 'x-docs-token': TOKEN } } } } } }];
  return { project, path, written, reported };
}

async function echoed(scenario: Readonly<{ events: readonly OpenCodeRecordedEvent[]; config?: readonly unknown[]; reloadedConfig?: readonly unknown[] }>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-sources-')));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), DOCS_TOKEN: TOKEN };
  const harness = await createOpenCodeHarness({ ...scenario, events: [scenario.events] } as never, { driverConfiguration: { credentials: 'harness-login', env } });
  try {
    return streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'))).outputs);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

test('a project opencode.jsonc whose MCP header OpenCode expands from {env:NAME}: the token it substituted, echoed in output, is replaced, '
  + 'and the file is read, never rewritten', { timeout: 30_000 }, async () => {
  const { project, path, written, reported } = projectFile();
  try {
    assert.deepEqual(await echoed({ events: replying(), config: reported }), ['The docs server answered with [REDACTED].']);
    assert.equal(readFileSync(path, 'utf8'), written);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('OpenCode reloading its configuration (config.updated) is read again before what it sends next: a header token the reload adds is replaced',
  { timeout: 30_000 }, async () => {
    const { project, reported } = projectFile();
    try {
      const reload = { event: { type: 'config.updated', data: {} } } as OpenCodeRecordedEvent;
      assert.deepEqual(await echoed({ events: replying([reload]), config: [], reloadedConfig: reported }), ['The docs server answered with [REDACTED].']);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
